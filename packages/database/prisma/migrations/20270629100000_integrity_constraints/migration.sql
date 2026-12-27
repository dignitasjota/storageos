-- Restricciones de integridad pendientes (BD-009, BD-010 y BD-012).
--
--   * Las cascadas que se llevarían registros fiscales o pruebas al borrar la
--     fila padre pasan a `NO ACTION` (y `payments.invoice_id` deja de vaciarse).
--     `NO ACTION` impide el borrado directo igual que `RESTRICT`, pero no
--     estorba al borrado en cascada de un tenant entero.
--   * `CHECK` de importes, porcentajes y de los estados que sostienen índices
--     parciales de dinero.
--   * Claves ajenas de columnas de dinero y de contrato que no la tenían.
--
-- La migración no puede dejar el despliegue parado:
--   * una restricción con filas que la incumplen NO se crea (ni siquiera
--     `NOT VALID`: rechazaría cualquier cambio posterior de esas filas);
--   * las demás se crean `NOT VALID` pidiendo todos los bloqueos a la vez, con
--     plazo corto y reintentos; si no se consiguen, se avisa y se sigue;
--   * la validación va en la migración siguiente.
--
-- Para el dueño:
--   SELECT * FROM integrity_check();          -- estado e incumplimientos
--   SELECT integrity_add(); SELECT integrity_validate();  -- tras corregirlos
--   SELECT * FROM invoice_payment_mismatches();           -- cobros que no cuadran

CREATE FUNCTION integrity_list()
RETURNS TABLE (
  child text, constraint_name text, kind text, expression text,
  col text, parent text, delete_action text, update_action text
)
LANGUAGE sql IMMUTABLE AS $$
  -- Importes y porcentajes. Un abono (total negativo) se salda con lo pagado
  -- en negativo.
  SELECT v.t, v.n, 'check', v.e, NULL, NULL, NULL, NULL
    FROM (VALUES
      ('payments', 'payments_amount_positive_check', 'amount > 0'),
      ('payments', 'payments_refunded_amount_check',
        'refunded_amount >= 0 AND refunded_amount <= amount'),
      ('invoices', 'invoices_amount_paid_check', 'amount_paid >= 0 OR total < 0'),
      ('invoices', 'invoices_amount_refunded_check', 'amount_refunded >= 0 OR total < 0'),
      ('invoices', 'invoices_withholding_pct_check', 'withholding_pct BETWEEN 0 AND 100'),
      ('invoice_items', 'invoice_items_tax_rate_check', 'tax_rate BETWEEN 0 AND 100'),
      ('invoice_refunds', 'invoice_refunds_amount_check', 'amount > 0'),
      ('contracts', 'contracts_price_monthly_check', 'price_monthly >= 0'),
      ('contracts', 'contracts_deposit_amount_check', 'deposit_amount >= 0'),
      ('contracts', 'contracts_deposit_returned_check',
        'deposit_returned_amount >= 0 AND deposit_returned_amount <= deposit_amount'),
      ('contracts', 'contracts_irpf_pct_check', 'irpf_retention_pct BETWEEN 0 AND 100'),
      ('contracts', 'contracts_prepay_pct_check', 'prepay_discount_pct BETWEEN 0 AND 100'),
      -- Estados. Un valor nuevo exige una migración que amplíe su lista.
      ('invoices', 'invoices_kind_check',
        $e$kind IN ('invoice', 'deposit_receipt', 'legacy_balance')$e$),
      ('sepa_remittance_items', 'sepa_remittance_items_status_check',
        $e$status IN ('pending', 'collected', 'failed', 'returned', 'cancelled', 'unapplied')$e$),
      ('sepa_mandates', 'sepa_mandates_status_check',
        $e$status IN ('active', 'replacing', 'cancelled', 'expired')$e$),
      ('sepa_remittances', 'sepa_remittances_status_check',
        $e$status IN ('generated', 'confirmed', 'cancelled')$e$),
      ('redsys_orders', 'redsys_orders_status_check',
        $e$status IN ('pending', 'charging', 'replaced', 'expired', 'paid', 'failed')$e$),
      ('payment_plans', 'payment_plans_status_check',
        $e$status IN ('active', 'completed', 'broken', 'cancelled')$e$),
      ('platform_invoices', 'platform_invoices_status_check',
        $e$status IN ('issued', 'rectified', 'cancelled')$e$),
      ('tenant_subscription_payments', 'tenant_subscription_payments_status_check',
        $e$status IN ('paid', 'pending', 'failed', 'void', 'voided', 'refunded', 'partially_refunded')$e$)
    ) AS v(t, n, e)
  UNION ALL
  SELECT v.t, format('%s_%s_fkey', v.t, v.c), 'fk', NULL, v.c, v.p, v.d, v.u
    FROM (VALUES
      -- Ya existían: cambia lo que hacen al borrar el padre.
      ('verifactu_records', 'invoice_id', 'invoices', 'NO ACTION', 'NO ACTION'),
      ('invoice_refunds', 'invoice_id', 'invoices', 'NO ACTION', 'NO ACTION'),
      ('payments', 'invoice_id', 'invoices', 'NO ACTION', 'CASCADE'),
      ('sepa_mandates', 'customer_id', 'customers', 'NO ACTION', 'CASCADE'),
      ('contract_signatures', 'contract_id', 'contracts', 'NO ACTION', 'CASCADE'),
      ('legal_doc_acceptances', 'customer_id', 'customers', 'NO ACTION', 'CASCADE'),
      ('cash_closures', 'facility_id', 'facilities', 'NO ACTION', 'CASCADE'),
      ('owner_statements', 'owner_id', 'owners', 'NO ACTION', 'NO ACTION'),
      ('unit_cessions', 'unit_id', 'units', 'NO ACTION', 'NO ACTION'),
      -- Nuevas.
      ('contracts', 'deposit_service_invoice_id', 'invoices', 'SET NULL', 'NO ACTION'),
      ('reservations', 'converted_contract_id', 'contracts', 'SET NULL', 'NO ACTION'),
      ('invoice_items', 'related_unit_id', 'units', 'SET NULL', 'NO ACTION'),
      ('invoice_series', 'facility_id', 'facilities', 'SET NULL', 'NO ACTION'),
      ('platform_redsys_orders', 'payment_id', 'tenant_subscription_payments',
        'SET NULL', 'NO ACTION'),
      ('platform_coupon_redemptions', 'payment_id', 'tenant_subscription_payments',
        'SET NULL', 'NO ACTION'),
      ('tenant_subscription_payments', 'coupon_id', 'platform_coupons', 'SET NULL', 'NO ACTION'),
      ('tenant_subscriptions', 'coupon_redemption_id', 'platform_coupon_redemptions',
        'SET NULL', 'NO ACTION')
    ) AS v(t, c, p, d, u)
  UNION ALL
  -- La clave compuesta con tenant de los cobros (migración 20270627100000).
  SELECT 'payments', 'payments_invoice_id_tenant_fkey', 'tenant_fk', NULL,
         'invoice_id', 'invoices', 'NO ACTION', 'NO ACTION'
$$;

-- La lista de claves con tenant refleja la nueva acción de los cobros.
CREATE OR REPLACE FUNCTION tenant_fk_list()
RETURNS TABLE (child text, col text, parent text, delete_action text)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    ('contracts', 'unit_id', 'units', 'RESTRICT'),
    ('contracts', 'customer_id', 'customers', 'RESTRICT'),
    ('invoices', 'customer_id', 'customers', 'RESTRICT'),
    ('invoices', 'contract_id', 'contracts', 'SET NULL (contract_id)'),
    ('payments', 'invoice_id', 'invoices', 'NO ACTION'),
    ('access_credentials', 'customer_id', 'customers', 'CASCADE'),
    ('access_devices', 'facility_id', 'facilities', 'CASCADE'),
    ('camera_devices', 'facility_id', 'facilities', 'CASCADE'),
    ('units', 'facility_id', 'facilities', 'RESTRICT')
$$;

-- Estado de cada restricción y filas que la incumplen. `falta` también cuando
-- la clave existe pero con la acción de borrado anterior.
CREATE FUNCTION integrity_check()
RETURNS TABLE (
  table_name text, constraint_name text, status text, violations bigint, sample_ids text
)
LANGUAGE plpgsql AS $$
DECLARE
  item record;
  query text;
BEGIN
  FOR item IN SELECT * FROM integrity_list() LOOP
    table_name := item.child;
    constraint_name := item.constraint_name;
    SELECT CASE WHEN c.convalidated THEN 'validada' ELSE 'sin validar' END
      INTO status
      FROM pg_constraint c
     WHERE c.conname = item.constraint_name
       AND c.conrelid = to_regclass(item.child)
       AND (item.kind = 'check'
            OR c.confdeltype = CASE item.delete_action WHEN 'SET NULL' THEN 'n' ELSE 'a' END);
    IF NOT FOUND THEN
      status := 'falta';
    END IF;
    query := CASE item.kind
      WHEN 'check' THEN
        format(
          'SELECT coalesce(to_jsonb(c)->>''id'', to_jsonb(c)->>''order'') AS id
             FROM %I c WHERE (%s) IS FALSE',
          item.child, item.expression)
      WHEN 'fk' THEN
        format(
          'SELECT coalesce(to_jsonb(c)->>''id'', to_jsonb(c)->>''order'') AS id FROM %I c WHERE c.%I IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM %I p WHERE p.id = c.%I)',
          item.child, item.col, item.parent, item.col)
      ELSE
        format(
          'SELECT coalesce(to_jsonb(c)->>''id'', to_jsonb(c)->>''order'') AS id FROM %I c JOIN %I p ON p.id = c.%I
            WHERE p.tenant_id <> c.tenant_id',
          item.child, item.parent, item.col)
    END;
    EXECUTE format(
      'SELECT count(*), array_to_string((array_agg(q.id))[1:20], %L) FROM (%s) q', ', ', query
    ) INTO violations, sample_ids;
    RETURN NEXT;
  END LOOP;
END
$$;

-- Crea lo que falte y no tenga incumplimientos. Se puede repetir.
CREATE FUNCTION integrity_add(max_attempts integer DEFAULT 30)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  item record;
  pending text[] := '{}';
  tables text;
  previous_timeout text := current_setting('lock_timeout');
BEGIN
  FOR item IN SELECT * FROM integrity_check() WHERE status = 'falta' LOOP
    IF item.violations > 0 THEN
      RAISE WARNING '%: % fila(s) la incumplen; no se crea (SELECT * FROM integrity_check();)',
        item.constraint_name, item.violations;
    ELSE
      pending := pending || item.constraint_name;
    END IF;
  END LOOP;

  -- Sin su índice único, la clave compuesta la crea `tenant_fk_add()`.
  IF to_regclass('invoices_tenant_id_id_key') IS NULL THEN
    pending := array_remove(pending, 'payments_invoice_id_tenant_fkey');
  END IF;
  IF cardinality(pending) = 0 THEN
    RETURN true;
  END IF;

  SELECT string_agg(DISTINCT quote_ident(t.name), ', ')
    INTO tables
    FROM integrity_list() l
    CROSS JOIN LATERAL (VALUES (l.child), (l.parent)) AS t(name)
   WHERE l.constraint_name = ANY (pending) AND t.name IS NOT NULL;

  FOR attempt IN 1..max_attempts LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '1s', true);
      -- Todos los bloqueos antes de tocar nada: si uno no llega, el bloque se
      -- deshace y los suelta.
      EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', tables);

      FOR item IN SELECT * FROM integrity_list() l WHERE l.constraint_name = ANY (pending) LOOP
        IF item.kind = 'check' THEN
          EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID',
            item.child, item.constraint_name, item.expression);
        ELSE
          EXECUTE format(
            'ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I,
               ADD CONSTRAINT %I FOREIGN KEY (%s) REFERENCES %I (%s)
               ON UPDATE %s ON DELETE %s NOT VALID',
            item.child, item.constraint_name, item.constraint_name,
            CASE item.kind WHEN 'tenant_fk' THEN 'tenant_id, ' ELSE '' END || quote_ident(item.col),
            item.parent,
            CASE item.kind WHEN 'tenant_fk' THEN 'tenant_id, id' ELSE 'id' END,
            item.update_action, item.delete_action);
        END IF;
      END LOOP;

      PERFORM set_config('lock_timeout', previous_timeout, true);
      RETURN true;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF attempt < max_attempts THEN
        PERFORM pg_sleep(2);
      END IF;
    END;
  END LOOP;

  RAISE WARNING 'Restricciones sin crear (tablas ocupadas). Repetir: SELECT integrity_add(); SELECT integrity_validate();';
  RETURN false;
END
$$;

-- Valida las que no tengan incumplimientos. Nunca falla.
CREATE FUNCTION integrity_validate()
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  item record;
  previous_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  FOR item IN SELECT * FROM integrity_check() WHERE status = 'sin validar' LOOP
    IF item.violations > 0 THEN
      RAISE WARNING '%: % fila(s) la incumplen; queda sin validar (SELECT * FROM integrity_check();)',
        item.constraint_name, item.violations;
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I',
        item.table_name, item.constraint_name);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING '%: no se ha podido validar (%)', item.constraint_name, SQLERRM;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', previous_timeout, true);
END
$$;

-- Facturas emitidas cuyo «pagado» no coincide con la suma de sus cobros (los
-- devueltos a través de un reembolso siguen contando: lo devuelto va aparte).
-- Solo lectura; con el rol de la aplicación, RLS la limita a su tenant.
CREATE FUNCTION invoice_payment_mismatches()
RETURNS TABLE (
  tenant_id uuid, invoice_id uuid, invoice_number text, total numeric,
  amount_paid numeric, payments_total numeric
)
LANGUAGE sql STABLE AS $$
  SELECT i.tenant_id, i.id, i.invoice_number::text, i.total, i.amount_paid,
         COALESCE(sum(p.amount), 0)
    FROM invoices i
    LEFT JOIN payments p
      ON p.invoice_id = i.id
     AND p.status::text IN ('succeeded', 'partially_refunded', 'refunded')
   WHERE i.deleted_at IS NULL
     AND i.total > 0
     AND i.status::text NOT IN ('draft', 'cancelled')
   GROUP BY i.id
  HAVING i.amount_paid <> COALESCE(sum(p.amount), 0)
$$;

SELECT integrity_add();
