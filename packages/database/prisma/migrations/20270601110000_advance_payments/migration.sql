-- Pago por adelantado desde el área de clientes: borrador que se emite al
-- cobrarse y que, si no se paga antes de esta hora, se descarta.
ALTER TABLE "invoices" ADD COLUMN "advance_expires_at" TIMESTAMPTZ(6);
CREATE INDEX "invoices_advance_expires_at_idx" ON "invoices" ("advance_expires_at")
  WHERE "advance_expires_at" IS NOT NULL;
