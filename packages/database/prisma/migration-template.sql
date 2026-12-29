-- Plantilla para una migración que toca tablas con datos (docs/MIGRACIONES.md).
-- Copiar a `migrations/<contador mayor que el último>_<nombre>/migration.sql`.

-- Si la tabla está ocupada, falla en 5 s en vez de dejar en cola todas las consultas.
SET lock_timeout = '5s';

-- Columna nueva: sin reescribir la tabla (admite nulo o tiene un DEFAULT constante).
ALTER TABLE "invoices" ADD COLUMN "example_note" TEXT;

-- Restricciones en dos pasos. NOT VALID no recorre la tabla:
ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_example_check" CHECK (total IS NOT NULL) NOT VALID;
-- En OTRA migración (en la misma, el bloqueo dura hasta el final):
--   ALTER TABLE "invoices" VALIDATE CONSTRAINT "invoices_example_check";

-- Índice sobre una tabla grande: en OTRA migración, con esta única sentencia:
--   CREATE INDEX CONCURRENTLY "invoices_example_idx" ON "invoices" ("example_note");
