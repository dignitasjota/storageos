-- Lista de cobros.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_tenant_created_idx" ON "payments" ("tenant_id", "created_at" DESC, "id" DESC);
