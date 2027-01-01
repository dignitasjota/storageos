-- Comprobaciones tras anonimizar. Cualquier fallo detiene el proceso y la base no se
-- marca como anonimizada (sin esa marca, staging no arranca).
\set ON_ERROR_STOP on
DO $checks$
DECLARE
  c record;
  n bigint;
  expected jsonb;
  bad text := '';
BEGIN
  -- Ni un secreto cifrado, ni un hash de contraseña, ni un IBAN español, en ninguna columna.
  FOR c IN
    SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
       AND data_type IN ('text', 'character varying', 'jsonb', 'json', 'ARRAY')
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE %I::text ~ %L', c.table_name, c.column_name,
      '(^|[^A-Za-z0-9_-])(v2\.[A-Za-z0-9_-]+\.)?[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+|\$argon2|ES\d{2} ?(\d{4} ?){5}')
      INTO n;
    IF n > 0 THEN bad := bad || format(E'\n- %s.%s: %s valores con aspecto de secreto o IBAN', c.table_name, c.column_name, n); END IF;
  END LOOP;

  -- Ninguna relación rota (durante la sustitución las claves ajenas estaban en pausa).
  FOR c IN
    SELECT k.conname, k.conrelid::regclass AS child, k.confrelid::regclass AS parent,
           string_agg(format('a.%I = b.%I', x.attname, y.attname), ' AND ') AS cond,
           string_agg(format('a.%I IS NOT NULL', x.attname), ' AND ') AS filled,
           (array_agg(y.attname))[1] AS pk
      FROM pg_constraint k
      CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS u(ck, pk)
      JOIN pg_attribute x ON x.attrelid = k.conrelid AND x.attnum = u.ck
      JOIN pg_attribute y ON y.attrelid = k.confrelid AND y.attnum = u.pk
     WHERE k.contype = 'f' AND k.connamespace = 'public'::regnamespace
     GROUP BY k.oid, k.conname, k.conrelid, k.confrelid
  LOOP
    EXECUTE format('SELECT count(*) FROM %s a WHERE %s AND NOT EXISTS (SELECT 1 FROM %s b WHERE %s)',
      c.child, c.filled, c.parent, c.cond) INTO n;
    IF n > 0 THEN bad := bad || format(E'\n- %s: %s filas de %s sin su %s', c.conname, n, c.child, c.parent); END IF;
  END LOOP;

  -- No se ha perdido ni un contrato, factura, cobro…
  SELECT before INTO expected FROM staging.environment;
  FOR c IN SELECT key, value::bigint AS total FROM jsonb_each_text(expected) LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', c.key) INTO n;
    IF n <> c.total THEN bad := bad || format(E'\n- %s: había %s y quedan %s', c.key, c.total, n); END IF;
  END LOOP;

  FOR c IN SELECT unnest(ARRAY['sessions','payment_methods','webhooks','api_keys','gateways','access_controllers',
      'redsys_settings','gocardless_settings','tenant_aeat_credentials','push_subscriptions']) AS t LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', c.t) INTO n;
    IF n > 0 THEN bad := bad || format(E'\n- %s tendría que estar vacía', c.t); END IF;
  END LOOP;
  SELECT count(*) INTO n FROM tenants WHERE custom_domain IS NOT NULL OR subdomain_ready_at IS NOT NULL;
  IF n > 0 THEN bad := bad || E'\n- quedan negocios con su dominio'; END IF;

  IF bad <> '' THEN RAISE EXCEPTION 'STAGING: la copia NO está anonimizada:%', bad; END IF;
END
$checks$;
\echo '[staging] comprobaciones correctas. Lo que hay:'
SELECT key AS dato, value AS total FROM jsonb_each_text((SELECT before FROM staging.environment)) ORDER BY key;
SELECT 'contratos ' || status::text AS dato, count(*) AS total FROM contracts GROUP BY status
UNION ALL SELECT 'facturas ' || status::text, count(*) FROM invoices GROUP BY status ORDER BY 1;
