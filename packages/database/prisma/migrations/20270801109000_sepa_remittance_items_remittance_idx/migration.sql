-- Adeudos de una remesa y borrado en cascada.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "sepa_remittance_items_remittance_idx" ON "sepa_remittance_items" ("remittance_id");
