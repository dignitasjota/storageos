-- Despliegue de versiones por tandas con parada automática, modo rescate del gateway y
-- asistente de puesta en marcha. Todo aditivo.

-- Versiones: porcentaje de gateways a los que se ofrece y parada automática.
ALTER TABLE "gateway_releases"
  ADD COLUMN "rollout_percent" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN "paused_at" TIMESTAMPTZ(6),
  ADD COLUMN "paused_reason" TEXT,
  ADD COLUMN "resumed_at" TIMESTAMPTZ(6);

ALTER TABLE "gateway_releases"
  ADD CONSTRAINT "gateway_releases_rollout_percent_check"
  CHECK ("rollout_percent" BETWEEN 1 AND 100);

-- Gateways: modo rescate (el SSH local reabierto por el instalador) y puesta en marcha.
ALTER TABLE "gateways"
  ADD COLUMN "rescue_active" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "rescue_notified_at" TIMESTAMPTZ(6),
  ADD COLUMN "commissioned_at" TIMESTAMPTZ(6),
  ADD COLUMN "commissioning" JSONB;
