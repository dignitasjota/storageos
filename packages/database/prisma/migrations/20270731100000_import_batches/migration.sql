-- Cada importación deja su lote: la huella del fichero (para avisar si se
-- repite) y lo que creó (para poder deshacerlo).
SET lock_timeout = '5s';

CREATE TABLE "import_batches" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "importer" TEXT NOT NULL,
  "file_hash" TEXT NOT NULL,
  "created_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "created_count" INTEGER NOT NULL DEFAULT 0,
  "created_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "undone_at" TIMESTAMPTZ(6),
  CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_batches_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE INDEX "import_batches_tenant_id_importer_file_hash_idx"
  ON "import_batches" ("tenant_id", "importer", "file_hash");

ALTER TABLE "import_batches" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "import_batches";
CREATE POLICY tenant_isolation ON "import_batches" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "import_batches" TO storageos_app;
