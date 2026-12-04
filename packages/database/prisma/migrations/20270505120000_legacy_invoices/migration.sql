-- Histórico de facturación de otro programa (p. ej. SpaceManager), de solo
-- consulta. Va en tablas aparte de `invoices` a propósito: ningún proceso de
-- cobro, fiscal, de informes ni de Veri*Factu lo lee. La deuda que quede
-- pendiente se importa aparte como saldo (`invoices.kind = 'legacy_balance'`) y
-- se puede enlazar a su factura del histórico (`balance_invoice_id`).

-- Cada importación es un lote: deshacerla borra sus facturas.
CREATE TABLE "legacy_invoice_batches" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "source_system" TEXT NOT NULL,
    "file_name" TEXT,
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT "legacy_invoice_batches_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "legacy_invoice_batches_tenant_idx"
    ON "legacy_invoice_batches" ("tenant_id", "created_at");

ALTER TABLE "legacy_invoice_batches"
    ADD CONSTRAINT "legacy_invoice_batches_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "legacy_invoice_batches"
    ADD CONSTRAINT "legacy_invoice_batches_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "legacy_invoices" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "tenant_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "contract_id" UUID,
    "source_system" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "issue_date" DATE NOT NULL,
    "due_date" DATE,
    "concept" TEXT,
    -- El trastero tal como venía en el fichero (aunque ya no exista).
    "unit_label" TEXT,
    "base" DECIMAL(12,2) NOT NULL,
    "tax_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "amount_paid" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "paid_at" DATE,
    -- El saldo pendiente creado a partir de esta factura, si lo hay.
    "balance_invoice_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    CONSTRAINT "legacy_invoices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "legacy_invoices_status_check" CHECK ("status" IN ('paid', 'pending', 'cancelled'))
);

CREATE UNIQUE INDEX "legacy_invoices_number_key"
    ON "legacy_invoices" ("tenant_id", "source_system", "number");
CREATE INDEX "legacy_invoices_customer_idx"
    ON "legacy_invoices" ("tenant_id", "customer_id", "issue_date");
CREATE INDEX "legacy_invoices_batch_idx" ON "legacy_invoices" ("batch_id");
CREATE INDEX "legacy_invoices_contract_idx" ON "legacy_invoices" ("contract_id");

ALTER TABLE "legacy_invoices"
    ADD CONSTRAINT "legacy_invoices_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "legacy_invoices"
    ADD CONSTRAINT "legacy_invoices_batch_id_fkey"
    FOREIGN KEY ("batch_id") REFERENCES "legacy_invoice_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "legacy_invoices"
    ADD CONSTRAINT "legacy_invoices_customer_id_fkey"
    FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "legacy_invoices"
    ADD CONSTRAINT "legacy_invoices_contract_id_fkey"
    FOREIGN KEY ("contract_id") REFERENCES "contracts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "legacy_invoices"
    ADD CONSTRAINT "legacy_invoices_balance_invoice_id_fkey"
    FOREIGN KEY ("balance_invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "legacy_invoice_batches" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "legacy_invoice_batches";
CREATE POLICY tenant_isolation ON "legacy_invoice_batches" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);

ALTER TABLE "legacy_invoices" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "legacy_invoices";
CREATE POLICY tenant_isolation ON "legacy_invoices" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
