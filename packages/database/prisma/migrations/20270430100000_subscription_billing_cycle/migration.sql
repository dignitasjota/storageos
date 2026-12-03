-- Ciclo de la suscripción guardado (mensual o anual) y deuda de una baja.
--
-- Hasta ahora el ciclo se deducía de la duración del periodo (más de 200 días =
-- anual). Con pago a mano el inicio del periodo no se movía nunca, así que a los
-- seis pagos mensuales el tenant pasaba a «anual»: deuda, próximo cargo y MRR
-- multiplicados (y con Basic, que no tiene precio anual, a 0 €).

ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "billing_cycle" TEXT NOT NULL DEFAULT 'monthly',
  ADD CONSTRAINT "tenant_subscriptions_billing_cycle_check"
    CHECK ("billing_cycle" IN ('monthly', 'yearly'));

-- Deuda que tenía al darse de baja (baja por impago): se anota para que no
-- desaparezca. NULL = se fue sin deber nada.
ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "cancelled_debt_amount" DECIMAL(12, 2),
  ADD COLUMN "cancelled_debt_periods" INTEGER,
  ADD COLUMN "cancelled_debt_since" TIMESTAMPTZ(6);

-- Relleno del ciclo.
-- 1) Stripe: el periodo lo fija Stripe (sin los días de crédito de los pagos a
--    mano), así que su duración sí dice el ciclo.
UPDATE "tenant_subscriptions"
SET "billing_cycle" = 'yearly'
WHERE "billing_mode" = 'stripe'
  AND "stripe_subscription_id" IS NOT NULL
  AND ("current_period_end" - make_interval(days => "manual_extension_days")) - "current_period_start"
      > INTERVAL '200 days';

-- 2) Pago a mano: el último pago del plan que alargó el periodo. Es anual si
--    cubre más de 200 días y su importe (con el descuento) se parece más al
--    precio anual del plan que a doce cuotas mensuales (con el IVA de la
--    plataforma si los precios van «+IVA»). SEPA y Redsys cobran siempre la
--    cuota mensual: se quedan en mensual.
WITH vat AS (
  SELECT CASE WHEN COALESCE((SELECT "prices_include_vat" FROM "platform_billing_settings" LIMIT 1), true)
              THEN 1::numeric
              ELSE 1 + COALESCE((SELECT "tax_rate" FROM "platform_billing_settings" LIMIT 1), 21) / 100
         END AS mult
),
last_plan_payment AS (
  SELECT DISTINCT ON (p."tenant_id")
    p."tenant_id",
    p."period_start",
    p."period_end",
    p."amount" + COALESCE(p."discount", 0) AS gross
  FROM "tenant_subscription_payments" p
  WHERE p."extended_period" = true
    AND p."status" IN ('paid', 'partially_refunded')
    AND p."period_start" IS NOT NULL
    AND p."period_end" IS NOT NULL
  ORDER BY p."tenant_id", p."period_end" DESC
)
UPDATE "tenant_subscriptions" s
SET "billing_cycle" = 'yearly'
FROM last_plan_payment l, "subscription_plans" pl, vat
WHERE s."tenant_id" = l."tenant_id"
  AND pl."id" = s."plan_id"
  AND s."billing_mode" = 'manual'
  AND l."period_end" - l."period_start" > INTERVAL '200 days'
  AND pl."price_yearly" > 0
  AND abs(l.gross - pl."price_yearly" * vat.mult * ((EXTRACT(EPOCH FROM (l."period_end" - l."period_start")) / 86400) / 365.0))
      < abs(l.gross - pl."price_monthly" * vat.mult * ((EXTRACT(EPOCH FROM (l."period_end" - l."period_start")) / 86400) / 30.4));

-- 3) Fuera de Stripe, el inicio del periodo pasa a ser el del último pago que
--    lo alargó hasta el fin actual (antes se quedaba en la fecha de alta).
UPDATE "tenant_subscriptions" s
SET "current_period_start" = l."period_start"
FROM (
  SELECT DISTINCT ON (p."tenant_id") p."tenant_id", p."period_start", p."period_end"
  FROM "tenant_subscription_payments" p
  WHERE p."extended_period" = true
    AND p."status" IN ('paid', 'partially_refunded')
    AND p."period_start" IS NOT NULL
    AND p."period_end" IS NOT NULL
  ORDER BY p."tenant_id", p."period_end" DESC
) l
WHERE s."tenant_id" = l."tenant_id"
  AND s."stripe_subscription_id" IS NULL
  AND s."billing_mode" <> 'stripe'
  AND l."period_end" = s."current_period_end"
  AND l."period_start" < s."current_period_end";

-- Cupón vigente aplicado en el cobro con tarjeta (Redsys) y en la remesa SEPA
-- (antes se cobraba el precio de lista aunque el tenant tuviera un cupón). Se
-- guarda en la orden y en el adeudo para anotar su uso al cobrarse.
ALTER TABLE "platform_redsys_orders"
  ADD COLUMN "coupon_id" UUID,
  ADD COLUMN "coupon_discount_cents" INTEGER,
  ADD COLUMN "coupon_periods" INTEGER;

ALTER TABLE "platform_sepa_remittance_items"
  ADD COLUMN "coupon_id" UUID,
  ADD COLUMN "coupon_discount_cents" INTEGER;
