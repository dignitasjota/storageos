-- Mejoras de los webhooks salientes.

-- Salud de cada webhook y pausa automática del que falla siempre. Los contadores
-- empiezan a cero: al desplegar no se pausa nada por lo que ya hubiera fallado.
ALTER TABLE "webhooks"
  ADD COLUMN "failing_since" TIMESTAMPTZ(6),
  ADD COLUMN "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "paused_at" TIMESTAMPTZ(6);

-- Plazo de la limpieza de envíos, editable desde el panel. Sin valor manda la
-- variable WEBHOOK_DELIVERIES_RETENTION_DAYS. Una sola fila.
CREATE TABLE "platform_webhook_settings" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "retention_days" INTEGER,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_webhook_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_webhook_settings_single_row" CHECK ("id" = 1),
  CONSTRAINT "platform_webhook_settings_retention_range"
    CHECK ("retention_days" IS NULL OR "retention_days" BETWEEN 7 AND 3650)
);

-- Tabla global: el rol de la aplicación no tiene acceso.
REVOKE ALL ON "platform_webhook_settings" FROM storageos_app;
