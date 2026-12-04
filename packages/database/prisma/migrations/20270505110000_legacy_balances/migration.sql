-- Saldos pendientes del sistema anterior (migración desde SpaceManager u otro
-- programa). Un saldo anterior es una deuda que el inquilino arrastra de una
-- factura que se emitió en el otro sistema: se cobra aquí (Deudores, remesas,
-- caja, portal…) pero no es una factura nuestra: sin numeración fiscal, sin
-- Veri*Factu, fuera de los libros, de Holded y de lo facturado.
--
-- Va en `invoices` con `kind = 'legacy_balance'` (como el justificante de
-- fianza) para que todo el cobro funcione igual.

-- 1) Lotes de importación (para deshacerlos).
CREATE TABLE "legacy_balance_imports" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "created_by_user_id" UUID,
  -- Programa del que vienen (SpaceManager, …).
  "source" TEXT NOT NULL DEFAULT 'SpaceManager',
  "debts_count" INTEGER NOT NULL DEFAULT 0,
  "debts_total" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  "credits_count" INTEGER NOT NULL DEFAULT 0,
  "credits_total" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  -- Saldos a favor sumados a `contracts.credit_balance`: [{contractId, amount}]
  -- (para restarlos al deshacer).
  "credits" JSONB NOT NULL DEFAULT '[]',
  "undone_at" TIMESTAMPTZ(6),
  "undone_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "legacy_balance_imports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "legacy_balance_imports_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "legacy_balance_imports_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id")
    REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "legacy_balance_imports_undone_by_user_id_fkey" FOREIGN KEY ("undone_by_user_id")
    REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "legacy_balance_imports_tenant_idx"
  ON "legacy_balance_imports" ("tenant_id", "created_at" DESC);

ALTER TABLE "legacy_balance_imports" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "legacy_balance_imports" FOR ALL TO storageos_app
  USING ("tenant_id" = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK ("tenant_id" = current_setting('app.current_tenant', true)::uuid);

-- 2) Datos del documento original y del lote.
ALTER TABLE "invoices"
  -- Número y fecha de la factura en el sistema anterior.
  ADD COLUMN "legacy_number" TEXT,
  ADD COLUMN "legacy_issue_date" DATE,
  -- Programa del que viene.
  ADD COLUMN "legacy_source" TEXT,
  ADD COLUMN "legacy_import_id" UUID,
  -- Sin recordatorios ni cobros automáticos (escalado de impagos, reintentos
  -- de cobro): lo importado no los dispara hasta activarlos a mano.
  ADD COLUMN "dunning_paused" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "invoices_legacy_import_id_fkey" FOREIGN KEY ("legacy_import_id")
    REFERENCES "legacy_balance_imports" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "invoices_legacy_import_idx" ON "invoices" ("legacy_import_id")
  WHERE "legacy_import_id" IS NOT NULL;

-- Un número original una sola vez por negocio (los anulados no cuentan).
CREATE UNIQUE INDEX "invoices_legacy_number_unique"
  ON "invoices" ("tenant_id", "legacy_number")
  WHERE "kind" = 'legacy_balance' AND "legacy_number" IS NOT NULL
    AND "status" <> 'cancelled' AND "deleted_at" IS NULL;
