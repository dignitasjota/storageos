-- Baja pedida con pago manual (2026-11-29): el tenant que paga el plan a mano
-- (transferencia/efectivo) pide la baja desde Suscripción. Se aplica al vencer
-- `current_period_end` si no ha pagado; un pago manual posterior la anula.
-- Solo añade columnas nulas: ningún tenant cambia de estado al migrar.
ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "cancel_requested_at" TIMESTAMPTZ(6),
  ADD COLUMN "cancel_request_reason" TEXT;
