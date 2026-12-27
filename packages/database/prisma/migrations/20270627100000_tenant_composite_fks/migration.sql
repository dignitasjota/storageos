-- Claves ajenas con tenant en las relaciones críticas (MT-003).
--
-- Las claves de una sola columna no impiden que una fila de un tenant apunte a
-- una de otro (PostgreSQL las comprueba sin RLS). Aquí se AÑADEN claves
-- compuestas `(tenant_id, x_id) → (tenant_id, id)`; las originales se quedan
-- (son las que Prisma conoce) y las nuevas repiten su acción al borrar. En las
-- de `SET NULL` se indica la columna: `tenant_id` nunca se vacía.
--
-- La migración no puede dejar el despliegue parado:
--   * las claves se crean `NOT VALID` (no recorren las filas que ya hay, pero
--     sí comprueban todo lo que se escriba desde ahora);
--   * los bloqueos se piden con plazo corto y se reintenta; si no se consiguen,
--     se avisa y la migración sigue (se repite a mano con las mismas funciones);
--   * la validación va en la migración siguiente, en otra transacción, y solo
--     si no hay filas incoherentes.
--
-- Para el dueño: SELECT * FROM tenant_fk_check();

CREATE FUNCTION tenant_fk_list()
RETURNS TABLE (child text, col text, parent text, delete_action text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('contracts', 'unit_id', 'units', 'RESTRICT'),
    ('contracts', 'customer_id', 'customers', 'RESTRICT'),
    ('invoices', 'customer_id', 'customers', 'RESTRICT'),
    ('invoices', 'contract_id', 'contracts', 'SET NULL (contract_id)'),
    ('payments', 'invoice_id', 'invoices', 'SET NULL (invoice_id)'),
    ('access_credentials', 'customer_id', 'customers', 'CASCADE'),
    ('access_devices', 'facility_id', 'facilities', 'CASCADE'),
    ('camera_devices', 'facility_id', 'facilities', 'CASCADE'),
    ('units', 'facility_id', 'facilities', 'RESTRICT')
$$;

-- Estado de cada relación y filas que apuntan a un registro de otro tenant.
CREATE FUNCTION tenant_fk_check()
RETURNS TABLE (relation text, constraint_name text, status text, mismatched bigint, sample_ids text)
LANGUAGE plpgsql AS $$
DECLARE
  fk record;
BEGIN
  FOR fk IN SELECT * FROM tenant_fk_list() LOOP
    relation := format('%s.%s -> %s', fk.child, fk.col, fk.parent);
    constraint_name := format('%s_%s_tenant_fkey', fk.child, fk.col);
    SELECT CASE WHEN c.convalidated THEN 'validada' ELSE 'sin validar' END
      INTO status
      FROM pg_constraint c
     WHERE c.conname = constraint_name AND c.conrelid = to_regclass(fk.child);
    IF NOT FOUND THEN
      status := 'falta';
    END IF;
    EXECUTE format(
      'SELECT count(*), array_to_string((array_agg(c.id))[1:20], %L)
         FROM %I c JOIN %I p ON p.id = c.%I
        WHERE p.tenant_id <> c.tenant_id',
      ', ', fk.child, fk.parent, fk.col
    ) INTO mismatched, sample_ids;
    RETURN NEXT;
  END LOOP;
END
$$;

-- Crea los índices únicos `(tenant_id, id)` y las claves que falten, todas o
-- ninguna. Se puede repetir.
CREATE FUNCTION tenant_fk_add(max_attempts integer DEFAULT 30)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  fk record;
  previous_timeout text := current_setting('lock_timeout');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_fk_check() k WHERE k.status = 'falta') THEN
    RETURN true;
  END IF;

  FOR attempt IN 1..max_attempts LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '1s', true);
      -- Se piden todos los bloqueos antes de tocar nada: si uno no llega, el
      -- bloque se deshace y los suelta (no se espera con tablas retenidas).
      -- Las lecturas siguen; las escrituras esperan lo que tarde esto.
      LOCK TABLE facilities, units, customers, contracts, invoices, payments,
        access_credentials, access_devices, camera_devices
        IN SHARE ROW EXCLUSIVE MODE;

      FOR fk IN SELECT DISTINCT l.parent FROM tenant_fk_list() l LOOP
        EXECUTE format(
          'CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (tenant_id, id)',
          fk.parent || '_tenant_id_id_key', fk.parent
        );
      END LOOP;

      FOR fk IN
        SELECT l.* FROM tenant_fk_list() l
         WHERE NOT EXISTS (
           SELECT 1 FROM pg_constraint c
            WHERE c.conname = format('%s_%s_tenant_fkey', l.child, l.col)
              AND c.conrelid = to_regclass(l.child)
         )
      LOOP
        EXECUTE format(
          'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I)
             REFERENCES %I (tenant_id, id) ON DELETE %s NOT VALID',
          fk.child, format('%s_%s_tenant_fkey', fk.child, fk.col), fk.col,
          fk.parent, fk.delete_action
        );
      END LOOP;

      PERFORM set_config('lock_timeout', previous_timeout, true);
      RETURN true;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF attempt < max_attempts THEN
        PERFORM pg_sleep(2);
      END IF;
    END;
  END LOOP;

  RAISE WARNING 'Claves ajenas con tenant sin crear (tablas ocupadas). Repetir: SELECT tenant_fk_add(); SELECT tenant_fk_validate();';
  RETURN false;
END
$$;

-- Valida las claves sin incumplimientos. No bloquea lecturas ni escrituras y
-- nunca falla: lo que no se pueda validar se queda como estaba.
CREATE FUNCTION tenant_fk_validate()
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  k record;
  previous_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR k IN SELECT * FROM tenant_fk_check() WHERE status = 'sin validar' LOOP
    IF k.mismatched > 0 THEN
      RAISE WARNING '%: % fila(s) apuntan a otro tenant; la clave queda sin validar (SELECT * FROM tenant_fk_check();)',
        k.relation, k.mismatched;
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format(
        'ALTER TABLE %I VALIDATE CONSTRAINT %I',
        split_part(k.relation, '.', 1), k.constraint_name
      );
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING '%: no se ha podido validar (%)', k.relation, SQLERRM;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', previous_timeout, true);
END
$$;

SELECT tenant_fk_add();
