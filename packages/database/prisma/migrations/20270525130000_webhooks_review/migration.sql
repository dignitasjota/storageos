-- Revisión de los webhooks salientes y de su limpieza.

-- La limpieza borra por antigüedad, «Hoy» busca los fallidos recientes y el
-- repaso de envíos atascados los pendientes: sin índices, cada uno recorría la
-- tabla entera.
CREATE INDEX "webhook_deliveries_created_at_idx" ON "webhook_deliveries" ("created_at");
CREATE INDEX "webhook_deliveries_status_created_at_idx" ON "webhook_deliveries" ("status", "created_at");
-- «¿Ha vuelto a funcionar después de este fallo?» (índice parcial: Prisma no lo representa).
CREATE INDEX "webhook_deliveries_success_idx" ON "webhook_deliveries" ("webhook_id", "created_at")
  WHERE "status" = 'success';

-- Al renovar el secreto, el anterior sigue firmando una cabecera aparte 24 horas.
ALTER TABLE "webhooks"
  ADD COLUMN "previous_secret" TEXT,
  ADD COLUMN "previous_secret_expires_at" TIMESTAMPTZ(6);

-- Un aviso de la pasarela solo cuenta como repetido si se terminó de procesar:
-- si el servidor se apaga a medias, el reintento del proveedor vuelve a entrar.
ALTER TABLE "processed_stripe_events" ADD COLUMN "completed_at" TIMESTAMPTZ(6);
UPDATE "processed_stripe_events" SET "completed_at" = "received_at";
ALTER TABLE "processed_gocardless_events" ADD COLUMN "completed_at" TIMESTAMPTZ(6);
UPDATE "processed_gocardless_events" SET "completed_at" = "received_at";

-- Cada ejecución de la limpieza de envíos (la nocturna y las manuales), para ver
-- cuándo fue la última, cuánto borró y si falló.
CREATE TABLE "platform_webhook_cleanup_runs" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "automatic" BOOLEAN NOT NULL,
  "retention_days" INTEGER NOT NULL,
  "deleted" INTEGER NOT NULL DEFAULT 0,
  "duration_ms" INTEGER NOT NULL DEFAULT 0,
  "error_message" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_webhook_cleanup_runs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "platform_webhook_cleanup_runs_automatic_created_at_idx"
  ON "platform_webhook_cleanup_runs" ("automatic", "created_at");

-- Tabla global: el rol de la aplicación no tiene acceso.
REVOKE ALL ON "platform_webhook_cleanup_runs" FROM storageos_app;
