-- Relación de columnas al importar: lo que el negocio eligió para cada
-- importador y juego de cabeceras, para proponerlo en el siguiente fichero.

CREATE TABLE "import_column_mappings" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "importer" TEXT NOT NULL,
  "headers_key" TEXT NOT NULL,
  "headers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "column_map" JSONB NOT NULL,
  "updated_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "import_column_mappings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_column_mappings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "import_column_mappings_tenant_id_importer_headers_key_key"
  ON "import_column_mappings" ("tenant_id", "importer", "headers_key");

ALTER TABLE "import_column_mappings" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "import_column_mappings";
CREATE POLICY tenant_isolation ON "import_column_mappings" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "import_column_mappings" TO storageos_app;
