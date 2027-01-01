-- Orden de la lista de inquilinos.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "customers_tenant_updated_idx" ON "customers" ("tenant_id", "updated_at" DESC, "id" DESC);
