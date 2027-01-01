-- La limpieza nocturna borra por fecha en todos los negocios.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_logs_occurred_brin" ON "audit_logs" USING BRIN ("occurred_at");
