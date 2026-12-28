-- Órdenes de Redsys: `applying` (aprobada, aplicándose a la factura) y `review`
-- (lo cobrado no es lo que se pidió).
ALTER TABLE "redsys_orders"
  ADD COLUMN "applying_at" TIMESTAMPTZ(6),
  ADD COLUMN "review_reason" TEXT,
  ADD COLUMN "review_notified_at" TIMESTAMPTZ(6);

-- La misma lista de restricciones, con los dos estados nuevos de Redsys.
CREATE OR REPLACE FUNCTION integrity_list()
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
        $e$status IN ('pending', 'charging', 'applying', 'review', 'replaced', 'expired', 'paid', 'failed')$e$),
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

-- Se cambia la restricción. Con filas que la incumplan se queda sin crear, igual
-- que en `integrity_add()`, sin parar el despliegue.
ALTER TABLE "redsys_orders" DROP CONSTRAINT IF EXISTS "redsys_orders_status_check";
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM redsys_orders WHERE status NOT IN ('pending', 'charging', 'applying', 'review', 'replaced', 'expired', 'paid', 'failed')
  ) THEN
    RAISE WARNING 'redsys_orders_status_check: hay filas que la incumplen; no se crea (SELECT * FROM integrity_check();)';
  ELSE
    ALTER TABLE redsys_orders ADD CONSTRAINT redsys_orders_status_check
      CHECK (status IN ('pending', 'charging', 'applying', 'review', 'replaced', 'expired', 'paid', 'failed'));
  END IF;
END
$$;
