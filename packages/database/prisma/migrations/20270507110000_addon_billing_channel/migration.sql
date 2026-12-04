-- Mejora 6 de «Catálogo y precios»: el extra se cobra por la misma vía que la cuota.

-- Baja programada al final del mes pagado (null = sin baja). Mientras no
-- llega, el extra sigue activo; no se cobra ningún mes que empiece desde ese día.
ALTER TABLE "tenant_subscription_addons" ADD COLUMN "cancel_at" TIMESTAMPTZ(6);

-- Recordatorios del escalado de impagos de un extra que se cobra aparte:
-- cuándo salió cada uno y de qué deuda (la fecha desde la que debe).
ALTER TABLE "tenant_subscription_addons" ADD COLUMN "reminder_1_at" TIMESTAMPTZ(6);
ALTER TABLE "tenant_subscription_addons" ADD COLUMN "reminder_2_at" TIMESTAMPTZ(6);
ALTER TABLE "tenant_subscription_addons" ADD COLUMN "reminders_for" TIMESTAMPTZ(6);

CREATE INDEX "tenant_subscription_addons_cancel_at_idx"
  ON "tenant_subscription_addons" ("cancel_at")
  WHERE "cancel_at" IS NOT NULL;

-- Pago de un extra con tarjeta o Bizum en el TPV de la plataforma: la orden
-- dice qué extra paga, desde qué fecha de cobro y cuántos meses.
ALTER TABLE "platform_redsys_orders" ADD COLUMN "tenant_addon_id" UUID;
ALTER TABLE "platform_redsys_orders" ADD COLUMN "addon_due_at" TIMESTAMPTZ(6);
ALTER TABLE "platform_redsys_orders" ADD COLUMN "addon_name" TEXT;

ALTER TABLE "platform_redsys_orders"
  ADD CONSTRAINT "platform_redsys_orders_tenant_addon_id_fkey"
  FOREIGN KEY ("tenant_addon_id") REFERENCES "tenant_subscription_addons"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "platform_redsys_orders_tenant_addon_idx"
  ON "platform_redsys_orders" ("tenant_addon_id")
  WHERE "tenant_addon_id" IS NOT NULL;
