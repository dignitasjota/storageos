-- TPV Redsys de la plataforma: mejoras de la revisión de 2026-12-03.

-- Último aviso recibido del banco (para la pantalla «Actividad del TPV») y el
-- interruptor de los avisos al tenant del cobro automático (primer rechazo y
-- caducidad de la tarjeta guardada; encendidos por defecto).
ALTER TABLE "platform_redsys_settings"
  ADD COLUMN "last_notification_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_notification_order" TEXT,
  ADD COLUMN "last_notification_result" TEXT,
  ADD COLUMN "card_notices_enabled" BOOLEAN NOT NULL DEFAULT true;

-- Cuándo llegó el aviso del banco de cada pedido.
ALTER TABLE "platform_redsys_orders"
  ADD COLUMN "notified_at" TIMESTAMPTZ(6);

CREATE INDEX "platform_redsys_orders_created_idx"
  ON "platform_redsys_orders" ("created_at" DESC, "order");

-- Avisos al tenant del cobro automático con tarjeta: uno por tenant, tipo y
-- clave (el periodo del primer rechazo, la tarjeta y el hito de su caducidad).
-- Tabla global: no la lee el rol de la aplicación.
CREATE TABLE "platform_redsys_card_notices" (
  "id"         UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id"  UUID NOT NULL,
  -- `charge_failed` | `card_expiring` | `card_expired`
  "kind"       TEXT NOT NULL,
  "key"        TEXT NOT NULL,
  "detail"     TEXT,
  "recipients" INTEGER NOT NULL DEFAULT 0,
  "delivered"  INTEGER NOT NULL DEFAULT 0,
  "problem"    TEXT,
  "sent_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_redsys_card_notices_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_redsys_card_notices_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "platform_redsys_card_notices_tenant_kind_key"
  ON "platform_redsys_card_notices" ("tenant_id", "kind", "key");
CREATE INDEX "platform_redsys_card_notices_sent_at_idx"
  ON "platform_redsys_card_notices" ("sent_at");

REVOKE ALL ON "platform_redsys_card_notices" FROM storageos_app;
