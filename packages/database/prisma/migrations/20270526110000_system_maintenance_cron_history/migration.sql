-- Las últimas ejecuciones de cada tarea programada (la más nueva primero).
ALTER TABLE "cron_heartbeats" ADD COLUMN "history" JSONB NOT NULL DEFAULT '[]';

-- Modo mantenimiento: los avisos del sistema callan hasta `until` (una sola fila).
CREATE TABLE "system_maintenance" (
  "id" SMALLINT NOT NULL DEFAULT 1,
  "started_at" TIMESTAMPTZ(6) NOT NULL,
  "until" TIMESTAMPTZ(6) NOT NULL,
  "started_by" TEXT,
  "note" TEXT,
  CONSTRAINT "system_maintenance_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "system_maintenance_single_row" CHECK ("id" = 1)
);

REVOKE ALL ON "system_maintenance" FROM storageos_app;
