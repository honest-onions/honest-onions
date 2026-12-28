-- One-time conversion. Preserve the order of each Cook's tasks and all
-- event identities. Use the existing tenant policy for each namespace.
DO $upgrade$
DECLARE
  tenant uuid;
  prior_namespace text := current_setting('hon.namespace_id', true);
BEGIN
  FOR tenant IN SELECT id FROM "namespace" LOOP
    PERFORM set_config('hon.namespace_id', tenant::text, true);
    UPDATE "cooks" c SET timeline = jsonb_set(c.timeline, '{tasks}', (
      SELECT jsonb_agg(
        (t - 'inferred') ||
        CASE
          WHEN t ? 'kind' THEN '{}'::jsonb
          WHEN NOT (t @> '{"inferred":true}') THEN '{"kind":"step"}'::jsonb
          WHEN t->>'node' ~ ':(enter|exit)$' THEN
            jsonb_build_object('kind','storage','phase',substring(t->>'node' from ':(enter|exit)$'))
          WHEN t->>'node' ~ '^(preheat|clean|move|wash)@' THEN
            jsonb_build_object('kind',split_part(t->>'node','@',1),
              'target',regexp_replace(regexp_replace(t->>'node','^[^@]+@',''),'#[0-9]+$',''))
          ELSE NULL
        END ORDER BY ordinal
      )
      FROM jsonb_array_elements(c.timeline->'tasks') WITH ORDINALITY AS a(t, ordinal)
    ))
    WHERE c.namespace_id = tenant AND jsonb_array_length(c.timeline->'tasks') > 0
      AND EXISTS (
        SELECT FROM jsonb_array_elements(c.timeline->'tasks') AS a(t)
        WHERE NOT (t ? 'kind') OR t ? 'inferred'
      );
    IF EXISTS (
      SELECT FROM "cooks" c, jsonb_array_elements(c.timeline->'tasks') AS a(t)
      WHERE c.namespace_id = tenant AND (NOT (t ? 'kind') OR t ? 'inferred')
    ) THEN
      RAISE EXCEPTION 'Unrecognized Cook task during task-kind migration';
    END IF;
  END LOOP;
  PERFORM set_config('hon.namespace_id', coalesce(prior_namespace, ''), true);
END;
$upgrade$;
