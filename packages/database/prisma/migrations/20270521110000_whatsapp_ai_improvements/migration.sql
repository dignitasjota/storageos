-- Mejoras de la IA de WhatsApp. Todo aditivo.

ALTER TABLE "platform_whatsapp_ai_settings"
  -- Proveedor de respaldo: apagado hasta que el super admin lo configure.
  ADD COLUMN "backup_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "backup_provider" TEXT NOT NULL DEFAULT 'openai',
  ADD COLUMN "backup_model" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "backup_base_url" TEXT,
  ADD COLUMN "backup_api_key_encrypted" TEXT,
  ADD COLUMN "backup_last_ok_at" TIMESTAMPTZ(6),
  ADD COLUMN "backup_last_error_at" TIMESTAMPTZ(6),
  ADD COLUMN "backup_last_error" TEXT,
  ADD COLUMN "backup_failing_since" TIMESTAMPTZ(6),
  ADD COLUMN "backup_failure_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "backup_failure_notified_at" TIMESTAMPTZ(6),
  -- Tokens máximos por respuesta (vacío = los de siempre).
  ADD COLUMN "max_output_tokens" INTEGER,
  -- Precio por millón de tokens de los modelos que no tienen precio conocido:
  -- { "modelo": { "inputPerMTokUsd": 1, "outputPerMTokUsd": 2 } }.
  ADD COLUMN "model_prices" JSONB NOT NULL DEFAULT '{}',
  -- Cambio para comparar el coste (en dólares) con el precio del extra (en euros).
  ADD COLUMN "usd_eur_rate" DECIMAL(6,4) NOT NULL DEFAULT 0.92,
  -- Avisar al super admin cuando un negocio llega al 80 % o al 100 %.
  ADD COLUMN "limit_alerts_enabled" BOOLEAN NOT NULL DEFAULT false;

-- Último fallo de la IA con las conversaciones de cada negocio.
ALTER TABLE "tenant_whatsapp_settings"
  ADD COLUMN "ai_last_error" TEXT,
  ADD COLUMN "ai_last_error_at" TIMESTAMPTZ(6);
