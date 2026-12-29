-- Una ejecución por regla y hecho, y las programadas a la vista.
-- Aditiva: las filas que ya existen quedan sin clave (NULL no choca en el índice).
ALTER TABLE "automation_runs" ADD COLUMN "dedupe_key" TEXT;
ALTER TABLE "automation_runs" ADD COLUMN "scheduled_for" TIMESTAMPTZ(6);

CREATE UNIQUE INDEX "automation_runs_rule_id_dedupe_key_key"
  ON "automation_runs"("rule_id", "dedupe_key");
