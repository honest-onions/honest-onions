-- One-time conversion. Preserve the order of each Cook's tasks and all
-- event identities. Use the existing tenant policy for each namespace.
DO $upgrade$
DECLARE
  tenant uuid;
  prior_namespace text := current_setting('hon.namespace_id', true);
  prior_lock_timeout text := current_setting('lock_timeout');
BEGIN
  -- A transaction-wide snapshot could miss a Cook committed while we wait.
  IF current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'Cook migration requires READ COMMITTED to see writes committed before the lock';
  END IF;
  -- Wait for old writers before taking the namespace snapshot. If they
  -- cannot drain, abort the cutover instead of queuing requests forever.
  IF prior_lock_timeout = '0' THEN
    SET LOCAL lock_timeout = '10s';
  END IF;
  LOCK TABLE "cooks" IN ACCESS EXCLUSIVE MODE;

  -- Old revisions name timeline on both reads and inserts. Once this
  -- transaction commits they must fail instead of mixing task formats.
  IF EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'cooks'::regclass AND attname = 'timeline' AND NOT attisdropped
  ) THEN
    ALTER TABLE "cooks" RENAME COLUMN timeline TO typed_timeline;
  END IF;

  FOR tenant IN SELECT id FROM "namespace" ORDER BY id LOOP
    PERFORM set_config('hon.namespace_id', tenant::text, true);
    UPDATE "cooks" c SET typed_timeline = jsonb_set(c.typed_timeline, '{tasks}', (
      SELECT jsonb_agg(
        (t - 'inferred') ||
        CASE
          -- A partially typed storage task still has its legacy event ID.
          WHEN t->>'kind' = 'storage' AND NOT (t ? 'source')
            AND substring(t->>'node' from ':(enter|exit)$') = t->>'phase' THEN
            jsonb_build_object('source', regexp_replace(t->>'node', ':(enter|exit)$', ''))
          WHEN t ? 'kind' THEN '{}'::jsonb
          WHEN NOT (t ? 'inferred') THEN '{"kind":"step"}'::jsonb
          WHEN NOT (t @> '{"inferred":true}') THEN NULL
          -- A split batch can already have @ in its expanded path.
          WHEN t->>'node' ~ '^.+:(enter|exit)$' THEN
            jsonb_build_object('kind', 'storage', 'phase', substring(t->>'node' from ':(enter|exit)$'),
              'source', regexp_replace(t->>'node', ':(enter|exit)$', ''))
          WHEN t->>'node' ~ '^(preheat|clean|move|wash)@' THEN
            jsonb_build_object('kind',split_part(t->>'node','@',1),
              'target',regexp_replace(regexp_replace(t->>'node','^[^@]+@',''),'#[0-9]+$',''))
          ELSE NULL
        END ORDER BY ordinal
      )
      FROM jsonb_array_elements(c.typed_timeline->'tasks') WITH ORDINALITY AS a(t, ordinal)
    ))
    WHERE c.namespace_id = tenant AND jsonb_array_length(c.typed_timeline->'tasks') > 0
      AND EXISTS (
        SELECT FROM jsonb_array_elements(c.typed_timeline->'tasks') AS a(t)
        WHERE NOT (t ? 'kind') OR t ? 'inferred' OR (t->>'kind' = 'storage' AND NOT (t ? 'source'))
      );
    -- Fail the entire upgrade on any unrecognized action, including in a
    -- partially upgraded timeline. An unknown legacy action above becomes
    -- JSON null until this check rejects it.
    IF EXISTS (
      SELECT FROM "cooks" c, jsonb_array_elements(c.typed_timeline->'tasks') AS a(t)
      WHERE c.namespace_id = tenant AND (
        jsonb_typeof(t->'node') = 'string' AND
        CASE
          WHEN t->>'kind' = 'step' THEN NOT (t ?| ARRAY['target', 'phase', 'source'])
          WHEN t->>'kind' = 'storage' THEN
            t->>'phase' IN ('enter', 'exit') AND NOT (t ? 'target') AND
            jsonb_typeof(t->'source') = 'string' AND t->>'source' ~ '[^[:space:]]'
          WHEN t->>'kind' IN ('preheat', 'clean', 'move', 'wash') THEN
            jsonb_typeof(t->'target') = 'string' AND t->>'target' ~ '[^[:space:]]' AND NOT (t ?| ARRAY['phase', 'source'])
          ELSE false
        END
      ) IS NOT TRUE
    ) THEN
      RAISE EXCEPTION 'Unrecognized Cook task during task-kind migration';
    END IF;
  END LOOP;
  PERFORM set_config('hon.namespace_id', coalesce(prior_namespace, ''), true);
  PERFORM set_config('lock_timeout', prior_lock_timeout, true);
END;
$upgrade$;
