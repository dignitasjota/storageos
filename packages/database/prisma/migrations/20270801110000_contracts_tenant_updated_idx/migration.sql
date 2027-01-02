-- Orden de la lista de contratos.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "contracts_tenant_updated_idx" ON "contracts" ("tenant_id", "updated_at" DESC, "id" DESC);
