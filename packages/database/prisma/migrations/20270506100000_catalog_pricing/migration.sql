-- Catálogo y precios (arreglos del 2026-12-04, área precio).
--
--  1. Precio del plan CONGELADO por suscripción (decisión 6): al cambiar el
--     precio del catálogo, los tenants actuales siguen con el suyo y nunca se
--     recalculan cuotas ya vencidas. Lo pone un disparador al crear la
--     suscripción y cada vez que cambia de plan (hay muchos sitios que cambian
--     el plan: así ninguno se olvida).
--  2. Ciclo anual solo con precio anual (decisión 8): el mismo disparador deja
--     en mensual una suscripción anual de un plan sin precio anual o por
--     trastero, y se corrigen las que ya lo están (sin tocar el periodo pagado).
--  3. Cupón ASIGNADO a la suscripción (decisiones 2-5): qué cupón tiene, desde
--     cuándo descuenta y cuántos meses (null = siempre). Sustituye a «el cupón
--     del último uso». Un uso (canje) por tenant: `used_count` = tenants que lo
--     han canjeado; las renovaciones no gastan usos.

ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "plan_price_monthly" DECIMAL(10, 2),
  ADD COLUMN "plan_price_yearly" DECIMAL(10, 2),
  ADD COLUMN "extra_unit_price" DECIMAL(10, 2),
  ADD COLUMN "coupon_id" UUID,
  ADD COLUMN "coupon_redemption_id" UUID,
  ADD COLUMN "coupon_months" INTEGER,
  ADD COLUMN "coupon_starts_at" TIMESTAMPTZ(6),
  ADD COLUMN "coupon_assigned_at" TIMESTAMPTZ(6);

ALTER TABLE "tenant_subscriptions"
  ADD CONSTRAINT "tenant_subscriptions_coupon_id_fkey"
  FOREIGN KEY ("coupon_id") REFERENCES "platform_coupons"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "tenant_subscriptions_coupon_id_idx" ON "tenant_subscriptions"("coupon_id");

-- El cupón con el que se cobró cada pago (para devolver su descuento si se
-- anula o se devuelve). Sin FK: el pago es la prueba aunque el cupón se borre.
ALTER TABLE "tenant_subscription_payments" ADD COLUMN "coupon_id" UUID;
UPDATE "tenant_subscription_payments" p
SET "coupon_id" = r."coupon_id"
FROM "platform_coupon_redemptions" r
WHERE r."payment_id" = p."id";

-- ---------------------------------------------------------------------------
-- 1 y 2. Disparador: precio congelado y ciclo anual solo con precio anual.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION tenant_subscriptions_freeze_plan_price() RETURNS trigger AS $$
DECLARE
  p RECORD;
  unit_price DECIMAL(10, 2);
BEGIN
  SELECT price_monthly, price_yearly, included_units INTO p
  FROM subscription_plans WHERE id = NEW.plan_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  -- Precio de un trastero de más (plan por trastero) de hoy (decisión 14).
  SELECT price_monthly INTO unit_price
  FROM subscription_addons WHERE slug = 'addon-extra-units';
  IF TG_OP = 'INSERT' THEN
    IF NEW.plan_price_monthly IS NULL THEN
      NEW.plan_price_monthly := p.price_monthly;
      NEW.plan_price_yearly := p.price_yearly;
    END IF;
    IF NEW.extra_unit_price IS NULL THEN
      NEW.extra_unit_price := unit_price;
    END IF;
  ELSIF NEW.plan_id IS DISTINCT FROM OLD.plan_id
    AND NEW.plan_price_monthly IS NOT DISTINCT FROM OLD.plan_price_monthly THEN
    -- Cambio de plan: el precio del plan nuevo, de hoy (y el del trastero de más).
    NEW.plan_price_monthly := p.price_monthly;
    NEW.plan_price_yearly := p.price_yearly;
    IF NEW.extra_unit_price IS NOT DISTINCT FROM OLD.extra_unit_price THEN
      NEW.extra_unit_price := unit_price;
    END IF;
  END IF;
  IF NEW.billing_cycle = 'yearly'
    AND (COALESCE(NEW.plan_price_yearly, p.price_yearly) <= 0 OR p.included_units IS NOT NULL) THEN
    NEW.billing_cycle := 'monthly';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tenant_subscriptions_freeze_plan_price
  BEFORE INSERT OR UPDATE OF plan_id, billing_cycle ON "tenant_subscriptions"
  FOR EACH ROW EXECUTE FUNCTION tenant_subscriptions_freeze_plan_price();

-- Precio de hoy congelado en cada suscripción.
UPDATE "tenant_subscriptions" s
SET "plan_price_monthly" = p."price_monthly",
    "plan_price_yearly" = p."price_yearly"
FROM "subscription_plans" p
WHERE p."id" = s."plan_id";

-- Precio del trastero de más congelado en la suscripción (decisión 14): el que
-- ya pagaba en su fila del extra interno o, si no tiene, el del catálogo. Si
-- baja a 0 trasteros de más y vuelve a subir, conserva este precio.
UPDATE "tenant_subscriptions" s
SET "extra_unit_price" = COALESCE(
  (SELECT a."price_monthly" FROM "tenant_subscription_addons" a
     JOIN "subscription_addons" c ON c."id" = a."addon_id"
   WHERE a."tenant_id" = s."tenant_id" AND c."slug" = 'addon-extra-units'
   LIMIT 1),
  (SELECT c."price_monthly" FROM "subscription_addons" c WHERE c."slug" = 'addon-extra-units')
);

-- Anuales de planes sin precio anual (o por trastero): pasan a mensual con el
-- mismo periodo pagado.
UPDATE "tenant_subscriptions" s
SET "billing_cycle" = 'monthly'
FROM "subscription_plans" p
WHERE p."id" = s."plan_id"
  AND s."billing_cycle" = 'yearly'
  AND (p."price_yearly" <= 0 OR p."included_units" IS NOT NULL);

-- ---------------------------------------------------------------------------
-- 3. Cupón asignado: relleno desde lo que hoy se deduce («el del último uso,
--    si le quedan cuotas y vale para su plan»). Las cuotas que le quedan pasan
--    a ser meses (decisión 2).
-- ---------------------------------------------------------------------------
WITH last_use AS (
  SELECT DISTINCT ON (r."tenant_id")
    r."tenant_id", r."coupon_id", r."created_at"
  FROM "platform_coupon_redemptions" r
  ORDER BY r."tenant_id", r."created_at" DESC
),
counted AS (
  SELECT l."tenant_id", l."coupon_id", l."created_at",
    c."duration_months", c."once_per_tenant", c."plan_ids",
    (SELECT count(*) FROM "platform_coupon_redemptions" x
      WHERE x."tenant_id" = l."tenant_id" AND x."coupon_id" = l."coupon_id") AS used
  FROM last_use l
  JOIN "platform_coupons" c ON c."id" = l."coupon_id"
)
UPDATE "tenant_subscriptions" s
SET "coupon_id" = k."coupon_id",
    "coupon_assigned_at" = k."created_at",
    "coupon_months" = CASE
      WHEN COALESCE(k."duration_months", CASE WHEN k."once_per_tenant" THEN 1 END) IS NULL THEN NULL
      ELSE COALESCE(k."duration_months", 1) - k."used"
    END
FROM counted k
WHERE s."tenant_id" = k."tenant_id"
  AND (cardinality(k."plan_ids") = 0 OR s."plan_id" = ANY(k."plan_ids"))
  AND (
    COALESCE(k."duration_months", CASE WHEN k."once_per_tenant" THEN 1 END) IS NULL
    OR COALESCE(k."duration_months", 1) - k."used" > 0
  );

-- Un uso = un canje por tenant: una fila por cupón y tenant (la primera), con
-- todo lo que ha descontado.
WITH firsts AS (
  SELECT DISTINCT ON ("coupon_id", "tenant_id") "id", "coupon_id", "tenant_id"
  FROM "platform_coupon_redemptions"
  ORDER BY "coupon_id", "tenant_id", "created_at" ASC
),
totals AS (
  SELECT "coupon_id", "tenant_id", sum("discount") AS total
  FROM "platform_coupon_redemptions"
  GROUP BY "coupon_id", "tenant_id"
)
UPDATE "platform_coupon_redemptions" r
SET "discount" = t."total"
FROM firsts f
JOIN totals t ON t."coupon_id" = f."coupon_id" AND t."tenant_id" = f."tenant_id"
WHERE r."id" = f."id";

DELETE FROM "platform_coupon_redemptions" r
WHERE r."id" NOT IN (
  SELECT DISTINCT ON ("coupon_id", "tenant_id") "id"
  FROM "platform_coupon_redemptions"
  ORDER BY "coupon_id", "tenant_id", "created_at" ASC
);

UPDATE "tenant_subscriptions" s
SET "coupon_redemption_id" = r."id"
FROM "platform_coupon_redemptions" r
WHERE s."coupon_id" IS NOT NULL
  AND r."coupon_id" = s."coupon_id"
  AND r."tenant_id" = s."tenant_id";

-- Usos = tenants que lo han canjeado.
UPDATE "platform_coupons" c
SET "used_count" = (
  SELECT count(DISTINCT r."tenant_id") FROM "platform_coupon_redemptions" r
  WHERE r."coupon_id" = c."id"
);

-- Un canje por cupón y tenant.
CREATE UNIQUE INDEX "platform_coupon_redemptions_coupon_tenant_key"
  ON "platform_coupon_redemptions"("coupon_id", "tenant_id");
