-- The previous API must fail closed once the new rows are visible. Keep
-- the lock through the copy and removal, all under the usual tenant policy.
DO $upgrade$
DECLARE
  tenant uuid;
  prior_namespace text := current_setting('hon.namespace_id', true);
  prior_lock_timeout text := current_setting('lock_timeout');
  prior_seq integer;
  copied bigint;
BEGIN
  IF current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'Grocery migration requires READ COMMITTED to see writes committed before the lock';
  END IF;
  IF prior_lock_timeout = '0' THEN
    SET LOCAL lock_timeout = '10s';
  END IF;
  -- Drain old writers before taking even the namespace snapshot.
  LOCK TABLE grocery_items IN ACCESS EXCLUSIVE MODE;

  FOR tenant IN SELECT id FROM namespace ORDER BY id LOOP
    PERFORM set_config('hon.namespace_id', tenant::text, true);
    CONTINUE WHEN NOT EXISTS (SELECT FROM grocery_items WHERE namespace_id = tenant);

    -- Match withHouseholdSync's lock order. Existing cursors, operation IDs
    -- and rows (including delete markers) must survive the cutover.
    INSERT INTO household_sync_clock (namespace_id) VALUES (tenant) ON CONFLICT DO NOTHING;
    SELECT seq INTO STRICT prior_seq FROM household_sync_clock WHERE namespace_id = tenant FOR UPDATE;

    -- Validate the source shape while the original table can still be kept.
    IF EXISTS (
      SELECT FROM grocery_items g, jsonb_array_elements(g.source) AS s(entry)
      WHERE g.namespace_id = tenant AND (
        jsonb_typeof(entry -> 'ref') = 'string' AND jsonb_typeof(entry -> 'version') = 'string' AND
        jsonb_typeof(entry -> 'params') = 'object' AND jsonb_typeof(entry -> 'choose') = 'object' AND
        NOT ((entry -> 'params') @? 'strict $.* ? (@.type() != "string")') AND
        NOT ((entry -> 'choose') @? 'strict $.* ? (@.type() != "string")') AND
        entry - ARRAY['ref', 'version', 'params', 'choose'] = '{}'::jsonb
      ) IS NOT TRUE
    ) THEN
      RAISE EXCEPTION 'Invalid grocery source during migration';
    END IF;

    -- One field per occurrence, even if two additions name the same Version.
    -- A device seeing an earlier cursor receives every copied row in list order.
    INSERT INTO household_sync_rows (namespace_id, kind, row_id, fields, deleted, seq, created_at)
    SELECT g.namespace_id, 'grocery', g.id,
      jsonb_build_object('product', g.product, 'text', g.text, 'checked', g.checked) ||
      coalesce((
        SELECT jsonb_object_agg('source:' || ordinal, entry::text)
        FROM jsonb_array_elements(g.source) WITH ORDINALITY AS s(entry, ordinal)
      ), '{}'::jsonb),
      false, prior_seq + row_number() OVER (ORDER BY g.created_at, g.id), g.created_at
    FROM grocery_items g WHERE g.namespace_id = tenant;
    GET DIAGNOSTICS copied = ROW_COUNT;
    IF copied <> (SELECT count(*) FROM grocery_items WHERE namespace_id = tenant) THEN
      RAISE EXCEPTION 'Incomplete grocery migration';
    END IF;
    UPDATE household_sync_clock SET seq = prior_seq + copied WHERE namespace_id = tenant;
  END LOOP;

  DROP TABLE grocery_items;
  PERFORM set_config('hon.namespace_id', coalesce(prior_namespace, ''), true);
  PERFORM set_config('lock_timeout', prior_lock_timeout, true);
EXCEPTION
  -- Postgres constraint errors can include the household, item ID or fields.
  WHEN integrity_constraint_violation OR data_exception THEN
    RAISE EXCEPTION 'Grocery migration stopped on invalid or conflicting data';
END;
$upgrade$;
