-- Revisión de «Facturas emitidas» del panel admin (cobros de la suscripción).

-- Cobro sin factura: por qué no se pudo emitir y cuándo falló por última vez
-- (falta el NIF del tenant, el certificado del negocio propio…). La tarea de
-- reparación lo reintenta y la página lo enseña con «Emitir».
ALTER TABLE "tenant_subscription_payments" ADD COLUMN "invoicing_error" TEXT;
ALTER TABLE "tenant_subscription_payments" ADD COLUMN "invoicing_failed_at" TIMESTAMPTZ(6);

-- Abono pendiente: el dinero de un cobro se devolvió (reembolso, contracargo,
-- adeudo devuelto, pago anulado) pero su factura no recibió la rectificativa.
-- Se acumula aquí hasta que se reintenta con éxito.
ALTER TABLE "platform_invoices" ADD COLUMN "credit_pending_amount" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "platform_invoices" ADD COLUMN "credit_pending_reason" TEXT;
ALTER TABLE "platform_invoices" ADD COLUMN "credit_error" TEXT;
ALTER TABLE "platform_invoices" ADD COLUMN "credit_failed_at" TIMESTAMPTZ(6);

-- Último reenvío por correo (enfriamiento de «Reenviar»).
ALTER TABLE "platform_invoices" ADD COLUMN "last_sent_at" TIMESTAMPTZ(6);

-- Pendientes de revisar (cobros sin factura y abonos pendientes).
CREATE INDEX "tenant_subscription_payments_invoicing_failed_at_idx"
  ON "tenant_subscription_payments" ("invoicing_failed_at") WHERE "invoicing_failed_at" IS NOT NULL;
CREATE INDEX "platform_invoices_credit_pending_idx"
  ON "platform_invoices" ("credit_failed_at") WHERE "credit_pending_amount" > 0;
