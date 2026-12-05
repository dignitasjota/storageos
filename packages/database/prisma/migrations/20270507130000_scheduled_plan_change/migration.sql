-- Decisión M6 del dueño (mejoras de «Catálogo y precios», 2026-12-04): cuando
-- el tenant baja de plan sin Stripe, el cambio se aplica al final del periodo
-- pagado. Hasta entonces conserva el plan (y sus funciones) y el cambio queda
-- programado, visible en Suscripción y anulable. Lo aplica la tarea diaria de
-- los cambios de precio.

ALTER TABLE "tenant_subscriptions" ADD COLUMN "scheduled_plan_id" UUID;
ALTER TABLE "tenant_subscriptions" ADD COLUMN "scheduled_billing_cycle" TEXT;
-- Cuándo se aplica (el fin del periodo pagado al programarlo).
ALTER TABLE "tenant_subscriptions" ADD COLUMN "scheduled_plan_at" TIMESTAMPTZ(6);
-- Cupón escrito al pedir el cambio (se asigna al aplicarlo).
ALTER TABLE "tenant_subscriptions" ADD COLUMN "scheduled_plan_coupon" TEXT;
ALTER TABLE "tenant_subscriptions" ADD COLUMN "scheduled_plan_requested_at" TIMESTAMPTZ(6);
ALTER TABLE "tenant_subscriptions" ADD COLUMN "scheduled_plan_by_user_id" UUID;

ALTER TABLE "tenant_subscriptions"
  ADD CONSTRAINT "tenant_subscriptions_scheduled_plan_id_fkey"
  FOREIGN KEY ("scheduled_plan_id") REFERENCES "subscription_plans"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "tenant_subscriptions"
  ADD CONSTRAINT "tenant_subscriptions_scheduled_billing_cycle_check"
  CHECK ("scheduled_billing_cycle" IS NULL OR "scheduled_billing_cycle" IN ('monthly', 'yearly'));

CREATE INDEX "tenant_subscriptions_scheduled_plan_at_idx"
  ON "tenant_subscriptions" ("scheduled_plan_at")
  WHERE "scheduled_plan_id" IS NOT NULL;

-- Cualquier otro cambio de plan (el super admin, una propuesta aceptada, el
-- paso a Stripe) deja sin efecto el cambio programado.
CREATE OR REPLACE FUNCTION tenant_subscriptions_clear_scheduled_plan() RETURNS trigger AS $$
BEGIN
  IF (NEW.plan_id IS DISTINCT FROM OLD.plan_id)
     OR (NEW.stripe_subscription_id IS NOT NULL AND OLD.stripe_subscription_id IS NULL) THEN
    NEW.scheduled_plan_id := NULL;
    NEW.scheduled_billing_cycle := NULL;
    NEW.scheduled_plan_at := NULL;
    NEW.scheduled_plan_coupon := NULL;
    NEW.scheduled_plan_requested_at := NULL;
    NEW.scheduled_plan_by_user_id := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tenant_subscriptions_clear_scheduled_plan
  BEFORE UPDATE OF plan_id, stripe_subscription_id ON "tenant_subscriptions"
  FOR EACH ROW EXECUTE FUNCTION tenant_subscriptions_clear_scheduled_plan();
