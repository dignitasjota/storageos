-- Historial de bloqueos y bloqueo temporal automático de IP reincidentes
-- (apagado por defecto).
ALTER TABLE "security_blocks" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'manual';

ALTER TABLE "platform_security_settings"
  ADD COLUMN "auto_block_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "auto_block_threshold" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN "auto_block_hours" INTEGER NOT NULL DEFAULT 24;

CREATE TABLE "security_block_history" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "kind" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "reason" TEXT,
  "source" TEXT NOT NULL DEFAULT 'manual',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "expires_at" TIMESTAMPTZ(6),
  "created_by_id" UUID,
  "created_by_name" TEXT,
  "ended_at" TIMESTAMPTZ(6),
  "ended_how" TEXT,
  "ended_by_id" UUID,
  "ended_by_name" TEXT,
  CONSTRAINT "security_block_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "security_block_history_kind_value_created_at_idx"
  ON "security_block_history" ("kind", "value", "created_at" DESC);
CREATE INDEX "security_block_history_created_at_idx"
  ON "security_block_history" ("created_at" DESC);
REVOKE ALL ON "security_block_history" FROM storageos_app;

-- Los bloqueos que ya existen entran en el historial.
INSERT INTO "security_block_history"
  ("kind", "value", "reason", "created_at", "expires_at", "created_by_id", "created_by_name")
SELECT b."kind", b."value", b."reason", b."created_at", b."expires_at", b."created_by_id", a."full_name"
FROM "security_blocks" b
LEFT JOIN "super_admins" a ON a."id" = b."created_by_id";
