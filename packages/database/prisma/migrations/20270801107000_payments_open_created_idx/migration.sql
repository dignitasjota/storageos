-- Repaso cada 15 minutos de los cobros sin respuesta, en todos los negocios.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_open_created_idx" ON "payments" ("created_at") WHERE "status" IN ('pending', 'processing');
