-- Comisión de la plataforma devuelta en los reembolsos de los cobros con
-- Stripe Connect. El informe de comisiones cuenta lo cobrado menos lo devuelto
-- (antes contaba la comisión entera de un cobro devuelto en parte y quitaba la
-- de los contracargos, que la plataforma no devuelve).
ALTER TABLE payments
  ADD COLUMN application_fee_refunded DECIMAL(12, 2) NOT NULL DEFAULT 0;

-- Relleno de lo ya devuelto desde la app: Stripe devolvía la comisión en
-- proporción al cargo entero (factura + fianza que iban en él). Las
-- devoluciones hechas fuera de la app (en el panel de Stripe) no devuelven la
-- comisión.
WITH charge_groups AS (
  SELECT gateway_payment_id, stripe_account_id, SUM(amount) AS charge_total
  FROM payments
  WHERE gateway = 'stripe'
    AND stripe_account_id IS NOT NULL
    AND gateway_payment_id IS NOT NULL
  GROUP BY gateway_payment_id, stripe_account_id
),
refunded_in_app AS (
  SELECT p.gateway_payment_id, p.stripe_account_id, SUM(r.amount) AS refunded
  FROM invoice_refunds r
  JOIN payments p ON p.id = r.payment_id
  WHERE r.via = 'gateway'
    AND p.gateway = 'stripe'
    AND p.stripe_account_id IS NOT NULL
    AND p.gateway_payment_id IS NOT NULL
  GROUP BY p.gateway_payment_id, p.stripe_account_id
)
UPDATE payments p
SET application_fee_refunded = LEAST(
  p.application_fee_amount,
  ROUND(p.application_fee_amount * ri.refunded / g.charge_total, 2)
)
FROM charge_groups g
JOIN refunded_in_app ri
  ON ri.gateway_payment_id = g.gateway_payment_id
 AND ri.stripe_account_id = g.stripe_account_id
WHERE p.gateway_payment_id = g.gateway_payment_id
  AND p.stripe_account_id = g.stripe_account_id
  AND p.application_fee_amount IS NOT NULL
  AND g.charge_total > 0;

-- Avisos de Stripe de una cuenta que el tenant ya desconectó: el tenant sale
-- del cobro hecho con esa cuenta.
CREATE INDEX "payments_stripe_account_id_idx" ON payments (stripe_account_id);
