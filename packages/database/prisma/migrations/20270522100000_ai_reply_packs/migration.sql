-- Paquetes de respuestas de IA: como «IA ampliada» (grants_ai_queries) para el
-- asistente del panel, un extra puede sumar respuestas al mes a la IA de
-- WhatsApp y al chat con IA de la web. Todo aditivo.

-- Respuestas al mes que añade un extra (por unidad contratada).
ALTER TABLE "subscription_addons"
  ADD COLUMN "grants_whatsapp_replies" INTEGER,
  ADD COLUMN "grants_web_chat_replies" INTEGER;

-- Respuestas de WhatsApp al mes por plan: { "<slug>": n }. Un plan que no esté
-- usa el general (monthly_reply_limit); el límite propio del tenant manda.
ALTER TABLE "platform_whatsapp_ai_settings" ADD COLUMN "plan_limits" JSONB;
