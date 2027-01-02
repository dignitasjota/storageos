-- Cada código tecleado en una puerta.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "access_credentials_tenant_method_preview_idx" ON "access_credentials" ("tenant_id", "method", "secret_preview");
