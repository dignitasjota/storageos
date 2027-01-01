-- Orden por defecto de la lista de facturas.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "invoices_tenant_created_idx" ON "invoices" ("tenant_id", "created_at" DESC, "id" DESC);
