-- Trasteros de un tipo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "units_unit_type_idx" ON "units" ("unit_type_id");
