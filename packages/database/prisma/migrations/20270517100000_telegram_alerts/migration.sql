-- Avisos al equipo por Telegram.

ALTER TABLE "tenants"
  ADD COLUMN "telegram_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "telegram_detail" BOOLEAN NOT NULL DEFAULT true;

-- Bot de la plataforma (un registro).
CREATE TABLE "platform_telegram_settings" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "bot_token_encrypted" TEXT,
  "bot_username" TEXT,
  "webhook_secret" TEXT,
  "webhook_error" TEXT,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_telegram_settings_pkey" PRIMARY KEY ("id")
);
REVOKE ALL ON "platform_telegram_settings" FROM storageos_app;

CREATE TABLE "telegram_chats" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID,
  "chat_id" TEXT NOT NULL,
  "title" TEXT,
  "prefs" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "telegram_chats_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "telegram_chats_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "telegram_chats_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "telegram_chats_tenant_id_user_id_key" ON "telegram_chats"("tenant_id", "user_id");
CREATE UNIQUE INDEX "telegram_chats_tenant_id_chat_id_key" ON "telegram_chats"("tenant_id", "chat_id");
-- Un solo grupo del equipo por negocio.
CREATE UNIQUE INDEX "telegram_chats_one_group" ON "telegram_chats"("tenant_id") WHERE "user_id" IS NULL;
CREATE INDEX "telegram_chats_chat_id_idx" ON "telegram_chats"("chat_id");

ALTER TABLE telegram_chats ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON telegram_chats
    FOR ALL
    TO storageos_app
    USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
    WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);

-- Incluido en los dos planes superiores. Se marca como ya sembrado para que el
-- arranque no lo vuelva a añadir si el super admin lo quita.
UPDATE "subscription_plans"
SET "tenant_features" = array_append("tenant_features", 'telegram_alerts')
WHERE "slug" IN ('pro', 'administrador') AND NOT ('telegram_alerts' = ANY ("tenant_features"));
UPDATE "subscription_plans"
SET "seeded_features" = array_append("seeded_features", 'telegram_alerts')
WHERE "slug" IN ('pro', 'administrador') AND NOT ('telegram_alerts' = ANY ("seeded_features"));
