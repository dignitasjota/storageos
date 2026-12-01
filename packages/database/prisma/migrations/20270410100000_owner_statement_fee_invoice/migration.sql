-- Plan Administrador v2: factura de honorarios desde la liquidación.
--
-- 1) El propietario como cliente del negocio: la factura de honorarios la emite
--    el negocio (no el propietario) a un cliente de tipo empresa con los datos
--    fiscales del propietario. Ese cliente queda enlazado al propietario y no
--    cuenta como inquilino (fuera de listas, cifras, campañas y correos
--    automáticos al inquilino). Uno por propietario.
ALTER TABLE "customers" ADD COLUMN "owner_id" UUID;
ALTER TABLE "customers"
  ADD CONSTRAINT "customers_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "owners"("id") ON DELETE SET NULL;
CREATE UNIQUE INDEX "customers_owner_id_key" ON "customers" ("owner_id") WHERE "owner_id" IS NOT NULL;

-- 2) Una sola factura de honorarios por liquidación.
ALTER TABLE "owner_statements" ADD COLUMN "fee_invoice_id" UUID;
ALTER TABLE "owner_statements"
  ADD CONSTRAINT "owner_statements_fee_invoice_id_fkey" FOREIGN KEY ("fee_invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL;
CREATE UNIQUE INDEX "owner_statements_fee_invoice_key" ON "owner_statements" ("fee_invoice_id") WHERE "fee_invoice_id" IS NOT NULL;
