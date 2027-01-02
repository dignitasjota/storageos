-- La limpieza nocturna borra por fecha en todos los negocios.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "communications_created_brin" ON "communications" USING BRIN ("created_at");
