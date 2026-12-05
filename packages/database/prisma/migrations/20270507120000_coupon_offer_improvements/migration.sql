-- Mejoras de «Catálogo y precios» del 2026-12-04, área cupones (mejoras 2, 3 y 7).
--
--  1. Propuestas que dejan de valer mientras están abiertas (plan desactivado,
--     cupón caducado, desactivado o agotado): por qué ya no se pueden aceptar
--     (`invalid_reason`), desde cuándo, y cuándo se avisó al tenant y a quien la
--     envió (una vez). Un cambio del catálogo que no la invalida (precio del
--     plan o de un extra, plan oculto) solo se avisa a quien la envió
--     (`changed_notified_at`, una vez).
--  2. El canje de un cupón guarda su origen con más detalle: `admin` (estado de
--     cuenta), `self` (el tenant en Suscripción), `offer` (al aceptar una
--     propuesta), `manual` (al registrar un pago a mano) y `stripe`. Los canjes
--     anteriores conservan `manual`/`stripe` (no se sabe de dónde vinieron).
--     La columna ya es texto: no hace falta tocarla.

ALTER TABLE "platform_quote_offers"
  ADD COLUMN "invalid_reason" TEXT,
  ADD COLUMN "invalid_at" TIMESTAMPTZ(6),
  ADD COLUMN "invalid_notified_at" TIMESTAMPTZ(6),
  ADD COLUMN "changed_notified_at" TIMESTAMPTZ(6);

-- La tarea horaria busca las abiertas que aún no ha revisado.
CREATE INDEX IF NOT EXISTS "platform_quote_offers_status_expires_idx"
  ON "platform_quote_offers" ("status", "expires_at");

-- «Usos» de un cupón: sus cobros, del más reciente al más antiguo.
CREATE INDEX IF NOT EXISTS "tenant_subscription_payments_coupon_idx"
  ON "tenant_subscription_payments" ("coupon_id", "created_at");
