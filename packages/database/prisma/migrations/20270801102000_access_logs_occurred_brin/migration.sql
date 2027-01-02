-- La limpieza nocturna borra por fecha en todos los negocios.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "access_logs_occurred_brin" ON "access_logs" USING BRIN ("occurred_at");
