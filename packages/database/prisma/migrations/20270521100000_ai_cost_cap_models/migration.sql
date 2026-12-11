-- Tope duro opcional del gasto de IA de la plataforma (USD al mes). NULL (lo de
-- por defecto) = sin tope; 0 = la IA de la plataforma bloqueada.
ALTER TABLE "platform_ai_settings"
  ADD COLUMN "monthly_cost_cap_usd" DECIMAL(10, 2),
  -- Modelo para el área de clientes y para las redacciones cortas; NULL = el general.
  ADD COLUMN "portal_model" TEXT,
  ADD COLUMN "draft_model" TEXT;
