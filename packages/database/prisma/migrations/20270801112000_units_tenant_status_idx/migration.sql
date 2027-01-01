-- Recuentos de trasteros por estado.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "units_tenant_status_idx" ON "units" ("tenant_id", "status");
