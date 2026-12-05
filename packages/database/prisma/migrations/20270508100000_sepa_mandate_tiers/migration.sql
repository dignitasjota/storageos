-- Domiciliación SEPA de la plataforma por tramos de clientes domiciliados
-- (2026-12-05). Ver `packages/shared/src/admin/sepa-mandate-tiers.ts`.
--
--  1. Tramos de importe fijo en el catálogo (`subscription_addons.amount_bands`):
--     los lleva el extra interno «Domiciliaciones adicionales» (lo siembra el
--     bootstrap), editables en el panel admin.
--  2. En cada suscripción:
--     - `sepa_tiers_since`: desde cuándo se le aplican los tramos. Las
--       suscripciones que ya existen quedan sin ellos (NULL): su precio está
--       congelado (decisión 6) y solo los llevarán con un cambio programado
--       con aviso de 30 días. Las nuevas los llevan desde el alta (DEFAULT) y
--       quien cambia de plan, desde el cambio (disparador). Contratar el extra
--       SEPA los pone desde el código.
--     - `sepa_tier_bands`: los tramos congelados al empezar a aplicarlos.
--     - `sepa_mandates_count` / `_counted_at`: el último recuento.
--     - `sepa_tier_notices`: avisos ya enviados (uno por tramo).

ALTER TABLE "subscription_addons" ADD COLUMN "amount_bands" JSONB;

ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "sepa_tiers_since" TIMESTAMPTZ(6),
  ADD COLUMN "sepa_tier_bands" JSONB,
  ADD COLUMN "sepa_mandates_count" INTEGER,
  ADD COLUMN "sepa_mandates_counted_at" TIMESTAMPTZ(6),
  ADD COLUMN "sepa_tier_notices" TEXT[] NOT NULL DEFAULT '{}';

-- Las que se crean desde ahora los llevan desde el alta.
ALTER TABLE "tenant_subscriptions" ALTER COLUMN "sepa_tiers_since" SET DEFAULT now();

-- Cambiar de plan desde el despliegue los pone (por cualquier vía: panel,
-- autoservicio, Stripe, propuesta aceptada…).
CREATE OR REPLACE FUNCTION tenant_subscriptions_sepa_tiers_on_plan_change() RETURNS trigger AS $$
BEGIN
  IF NEW.plan_id IS DISTINCT FROM OLD.plan_id AND NEW.sepa_tiers_since IS NULL THEN
    NEW.sepa_tiers_since := now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tenant_subscriptions_sepa_tiers_on_plan_change
  BEFORE UPDATE OF plan_id ON "tenant_subscriptions"
  FOR EACH ROW EXECUTE FUNCTION tenant_subscriptions_sepa_tiers_on_plan_change();

-- El cambio de precio programado puede ser también «empezar a aplicar los
-- tramos de domiciliación» (`kind = 'sepa_tiers'`): se guardan con él.
ALTER TABLE "platform_price_changes" ADD COLUMN "sepa_bands" JSONB;
ALTER TABLE "platform_price_changes" DROP CONSTRAINT "platform_price_changes_kind_check";
ALTER TABLE "platform_price_changes"
  ADD CONSTRAINT "platform_price_changes_kind_check" CHECK ("kind" IN ('plan', 'addon', 'sepa_tiers'));
