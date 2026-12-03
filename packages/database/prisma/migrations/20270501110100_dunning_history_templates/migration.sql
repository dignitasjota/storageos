-- Historial de los recordatorios de impago: lo que se reclamaba en cada aviso
-- y a quién se envió (para cruzarlo con «Correos enviados»).
ALTER TABLE "platform_dunning_events" ADD COLUMN "amount" DECIMAL(12,2);
ALTER TABLE "platform_dunning_events" ADD COLUMN "recipients" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE INDEX "platform_dunning_events_sent_at_idx" ON "platform_dunning_events"("sent_at");

-- Textos propios de cada paso del escalado (asunto y cuerpo con variables).
ALTER TABLE "platform_dunning_settings" ADD COLUMN "templates" JSONB;
