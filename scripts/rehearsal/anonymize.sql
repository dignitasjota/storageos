-- Anonimiza EN EL SITIO una copia desechable de la base de datos. Nunca contra la
-- de producción: lo usa `scripts/rehearsal.sh` dentro de su propio contenedor.
--
-- Todo texto, JSON, IP y binario se sustituye, salvo las columnas de la lista
-- (estados, tipos, códigos…), que las migraciones pueden necesitar. Una columna
-- nueva queda anonimizada sin tocar nada aquí. La sustitución es la misma para el
-- mismo valor (se conservan cruces y unicidad) y cambia en cada ejecución.
-- Los importes, fechas, identificadores y enumerados no se tocan.
--
-- La usa también staging (`scripts/staging/anonymize.sql`), que antes pone valores de
-- mentira legibles en algunas columnas y las excluye con `anon.skip` (lista de
-- `tabla.*` y `tabla.columna` separada por comas). Sin esa variable, no se excluye nada.
\set ON_ERROR_STOP on
BEGIN;
-- Sin disparadores ni claves ajenas mientras se reescribe.
SET LOCAL session_replication_role = replica;
SELECT set_config('anon.salt', gen_random_uuid()::text, true) \g /dev/null

CREATE FUNCTION pg_temp.anon_hash(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(current_setting('anon.salt') || lower(v))
$$;

CREATE FUNCTION pg_temp.anon_text(v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN v IS NULL OR v = '' THEN v
    WHEN position('@' IN v) > 0 THEN 'u' || substr(pg_temp.anon_hash(v), 1, 16) || '@example.invalid'
    WHEN v ~ '^https?://' THEN 'https://example.invalid/' || substr(pg_temp.anon_hash(v), 1, 16)
    ELSE 'anon-' || substr(pg_temp.anon_hash(v), 1, 16)
  END
$$;

-- En JSON se conservan las claves, los números y lo que es claramente técnico
-- (identificadores, fechas, importes y valores del tipo `pago_pendiente`).
CREATE FUNCTION pg_temp.anon_json(v jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
BEGIN
  CASE jsonb_typeof(v)
    WHEN 'object' THEN
      RETURN COALESCE(
        (SELECT jsonb_object_agg(
           CASE WHEN position('@' IN key) > 0 THEN pg_temp.anon_text(key) ELSE key END,
           CASE
             WHEN key IN ('status','type','kind','mode','method','channel','source','code')
               AND value #>> '{}' ~ '^[a-z][a-z_]*$' THEN value
             ELSE pg_temp.anon_json(value)
           END)
         FROM jsonb_each(v)), '{}'::jsonb);
    WHEN 'array' THEN
      RETURN COALESCE(
        (SELECT jsonb_agg(pg_temp.anon_json(value) ORDER BY ordinality)
         FROM jsonb_array_elements(v) WITH ORDINALITY), '[]'::jsonb);
    WHEN 'string' THEN
      IF (v #>> '{}') ~ '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2})?)?|-?\d{1,6}(\.\d{1,4})?|[a-z]+(_[a-z0-9]+)+|[a-z]+\.[a-z_]+)$' THEN
        RETURN v;
      END IF;
      RETURN to_jsonb(pg_temp.anon_text(v #>> '{}'));
    ELSE
      RETURN v;
  END CASE;
END
$$;

DO $$
DECLARE
  -- Columnas que se conservan en cualquier tabla.
  keep CONSTANT text[] := ARRAY[
    'status','type','kind','source','channel','level','mode','method','provider','severity',
    'priority','category','categories','feature','features','tenant_features','seeded_features',
    'plan_slug','plan_slugs','plans','currency','country','locale','language','timezone',
    'time_zone','role','target_roles','target_plans','permissions','scopes','events','trigger',
    'direction','prefix','series','series_prefix','billing_cycle','tax_category','format',
    'environment','freq','frequency','grain','code','prompt_key','template_key','month','period',
    'period_key','dimension','metric','strategy','stage','via','origin','step','number',
    'contract_number','invoice_number','full_number','legacy_number','churn_reason',
    'lost_reason_code','discard_reason_code','reason_code','return_code','colour','color',
    'issued_by','temperature','verdict','weekdays','statuses','benefits'
  ];
  -- El slug de estas tablas lo usa el código; el de las demás identifica a un negocio.
  keep_slug CONSTANT text[] := ARRAY['subscription_plans','subscription_addons','platform_legal_documents'];
  skip CONSTANT text[] := string_to_array(COALESCE(current_setting('anon.skip', true), ''), ',');
  t record;
  sets text;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.tables c
    WHERE c.table_schema = 'public' AND c.table_type = 'BASE TABLE'
      AND c.table_name <> '_prisma_migrations'
      AND c.table_name || '.*' <> ALL (skip)
  LOOP
    SELECT string_agg(
      CASE
        WHEN data_type IN ('text','character varying','character') THEN
          CASE WHEN character_maximum_length IS NULL
            THEN format('%I = pg_temp.anon_text(%I)', column_name, column_name)
            ELSE format('%I = left(pg_temp.anon_text(%I::text), %s)', column_name, column_name, character_maximum_length)
          END
        WHEN data_type = 'jsonb' THEN format('%I = pg_temp.anon_json(%I)', column_name, column_name)
        WHEN data_type = 'json' THEN format('%I = pg_temp.anon_json(%I::jsonb)::json', column_name, column_name)
        WHEN data_type = 'ARRAY' THEN format(
          '%I = CASE WHEN %I IS NULL THEN NULL ELSE ARRAY(SELECT pg_temp.anon_text(e) FROM unnest(%I) WITH ORDINALITY AS u(e, o) ORDER BY o) END',
          column_name, column_name, column_name)
        WHEN data_type = 'inet' THEN format('%I = CASE WHEN %I IS NULL THEN NULL ELSE ''192.0.2.1''::inet END', column_name, column_name)
        WHEN data_type = 'bytea' THEN format('%I = CASE WHEN %I IS NULL THEN NULL ELSE ''\x00''::bytea END', column_name, column_name)
      END, ', ')
    INTO sets
    FROM information_schema.columns c
    WHERE table_schema = 'public' AND table_name = t.table_name AND is_generated = 'NEVER'
      AND (data_type IN ('text','character varying','character','jsonb','json','inet','bytea')
           -- Solo listas de texto: las de identificadores o números no dicen nada.
           OR udt_name IN ('_text','_varchar'))
      AND column_name <> ALL (keep)
      AND t.table_name || '.' || column_name <> ALL (skip)
      AND column_name !~ '_(status|type|mode|method|provider)$'
      AND NOT (column_name = 'slug' AND table_name = ANY (keep_slug))
      -- Con un valor por defecto del tipo 'none' o 'default' es una opción.
      AND NOT COALESCE(column_default ~ '^''[a-z][a-z0-9_.-]*''::(text|character varying)$', false)
      -- Las que tienen una lista cerrada de valores (CHECK ... = ANY) no admiten otros.
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint k
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
        WHERE k.contype = 'c' AND k.conrelid = format('public.%I', t.table_name)::regclass
          AND a.attname = c.column_name AND pg_get_constraintdef(k.oid) LIKE '%= ANY (ARRAY[%');

    IF sets IS NOT NULL THEN
      EXECUTE format('UPDATE public.%I SET %s', t.table_name, sets);
    END IF;
  END LOOP;
END
$$;

-- Red de seguridad: si queda un correo que no sea de mentira (una columna
-- conservada con datos personales), no se da la copia por anonimizada.
DO $$
DECLARE
  c record;
  found boolean;
BEGIN
  FOR c IN
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
      AND table_name || '.*' <> ALL
        (string_to_array(COALESCE(current_setting('anon.skip', true), ''), ','))
      AND data_type IN ('text','character varying','jsonb','json','ARRAY')
  LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%I WHERE %I::text ~* %L)',
      c.table_name, c.column_name, '[a-z0-9._%+-]+@(?!example\.invalid)[a-z0-9-]+\.[a-z]{2,}')
    INTO found;
    IF found THEN
      RAISE EXCEPTION 'Quedan correos sin anonimizar en %.%', c.table_name, c.column_name;
    END IF;
  END LOOP;
END
$$;
COMMIT;
