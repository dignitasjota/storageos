-- Resultado de cada tarea programada (no solo que se disparó) y ejecuciones
-- perdidas por un reinicio.
ALTER TABLE "cron_heartbeats"
  ADD COLUMN "processes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "time_zone" TEXT,
  ADD COLUMN "period_seconds" INTEGER,
  ADD COLUMN "last_finished_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_success_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_error_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_error" TEXT,
  ADD COLUMN "last_duration_ms" INTEGER,
  ADD COLUMN "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "missed_at" TIMESTAMPTZ(6);
