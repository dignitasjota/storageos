-- Lista de comunicaciones por páginas.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "communications_tenant_created_idx" ON "communications" ("tenant_id", "created_at" DESC, "id" DESC);
