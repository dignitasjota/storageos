-- Saber si la ejecución reservada terminó, para retomar la que se cortó. Aditiva:
-- las filas anteriores no tienen tarea apuntada y no se retoman.
SET lock_timeout = '5s';
ALTER TABLE "cron_runs"
  ADD COLUMN IF NOT EXISTS "finished_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "job" TEXT;
