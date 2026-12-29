-- La justificación de una simplificada de más de 400 € pasa a su propia columna
-- (iba como prefijo «[F2:motivo]» de las notas) y las notas internas se separan
-- de las que salen en la factura.
ALTER TABLE "invoices"
  ADD COLUMN "simplified_justification" TEXT,
  ADD COLUMN "internal_notes" TEXT;

UPDATE "invoices"
   SET "simplified_justification" = substring("notes" FROM '^\[F2:([a-z_]+)\]')
 WHERE "invoice_type" = 'F2' AND "notes" ~ '^\[F2:[a-z_]+\]';

-- Solo los borradores pierden el prefijo de las notas. En las demás se queda
-- como está (no se enseña): la descripción de los registros Veri*Factu
-- antiguos sin XML guardado se compone con las notas tal como estaban.
UPDATE "invoices"
   SET "notes" = NULLIF(btrim(regexp_replace("notes", '^\[F2:[a-z_]+\]\s*', '')), '')
 WHERE "status" = 'draft' AND "simplified_justification" IS NOT NULL;
