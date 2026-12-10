-- Arreglos de la IA de WhatsApp. Todo aditivo.

-- IA de la plataforma: una sola fila (se conserva la última que se tocó).
DELETE FROM "platform_whatsapp_ai_settings"
 WHERE "id" <> (
   SELECT "id" FROM "platform_whatsapp_ai_settings" ORDER BY "updated_at" DESC, "id" DESC LIMIT 1
 );
CREATE UNIQUE INDEX "platform_whatsapp_ai_settings_singleton" ON "platform_whatsapp_ai_settings" ((true));

-- Límite general: 0 = bloqueado, vacío = sin tope (hoy nadie lo tiene vacío).
ALTER TABLE "platform_whatsapp_ai_settings"
  ALTER COLUMN "monthly_reply_limit" DROP NOT NULL,
  -- Estado de la IA de la plataforma (para el super admin).
  ADD COLUMN "last_ok_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_error_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_error" TEXT,
  ADD COLUMN "failing_since" TIMESTAMPTZ(6),
  ADD COLUMN "failure_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "failure_notified_at" TIMESTAMPTZ(6);

-- El modo y el límite los decide el super admin: pasan al tenant para que no se
-- pierdan al desconectar el número. Las columnas antiguas quedan sin uso.
ALTER TABLE "tenants"
  ADD COLUMN "whatsapp_ai_mode" TEXT NOT NULL DEFAULT 'platform',
  ADD COLUMN "whatsapp_ai_monthly_limit" INTEGER;
UPDATE "tenants" t
   SET "whatsapp_ai_mode" = s."ai_mode",
       "whatsapp_ai_monthly_limit" = s."ai_monthly_limit"
  FROM "tenant_whatsapp_settings" s
 WHERE s."tenant_id" = t."id";

-- Un aviso por motivo (antes una sola marca al mes para todo).
ALTER TABLE "tenant_whatsapp_settings"
  ADD COLUMN "ai_no_ai_notified_month" TEXT,
  ADD COLUMN "ai_near_limit_notified_month" TEXT,
  ADD COLUMN "own_ai_failing_since" TIMESTAMPTZ(6);

-- Llamadas a la IA por conversación (tope diario, también las que se descartan)
-- y respuesta en curso (reserva del límite mensual).
ALTER TABLE "whatsapp_conversations"
  ADD COLUMN "ai_calls_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ai_calls_since" TIMESTAMPTZ(6),
  ADD COLUMN "ai_pending_since" TIMESTAMPTZ(6);

CREATE INDEX "whatsapp_messages_assistant_own_idx" ON "whatsapp_messages" ("tenant_id", "created_at")
  WHERE "sender" = 'assistant' AND "ai_key_source" = 'own';
