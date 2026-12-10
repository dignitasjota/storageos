-- Límites del asistente IA: 0 = bloqueado y NULL = sin tope, siempre.
ALTER TABLE "platform_ai_settings"
  ALTER COLUMN "monthly_query_limit" DROP NOT NULL,
  ALTER COLUMN "daily_user_limit" DROP NOT NULL,
  ALTER COLUMN "portal_daily_limit" DROP NOT NULL,
  ALTER COLUMN "web_monthly_limit" DROP NOT NULL,
  ALTER COLUMN "web_visitor_daily_limit" DROP NOT NULL;

-- En los topes diarios del panel y del área de clientes, 0 significaba «sin
-- tope»: pasa a NULL para que nada cambie. En los demás, 0 ya bloqueaba.
UPDATE "platform_ai_settings" SET "daily_user_limit" = NULL WHERE "daily_user_limit" = 0;
UPDATE "platform_ai_settings" SET "portal_daily_limit" = NULL WHERE "portal_daily_limit" = 0;

-- Tokens de la caché de prompts (van dentro de input_tokens): cada uno tiene su tarifa.
ALTER TABLE "ai_usage_events"
  ADD COLUMN "cache_write_tokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "cache_read_tokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "platform_ai_usage_events"
  ADD COLUMN "cache_write_tokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "cache_read_tokens" INTEGER NOT NULL DEFAULT 0;
