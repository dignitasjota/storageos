-- Un solo cambio dólar-euro: el de Finanzas (`platform_finance_settings`).
-- El de la IA de WhatsApp no ha llegado a usarse (nace y se quita en el mismo despliegue).
ALTER TABLE "platform_whatsapp_ai_settings" DROP COLUMN "usd_eur_rate";
