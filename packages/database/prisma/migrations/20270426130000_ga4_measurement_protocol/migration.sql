-- Conversión de pago medida en el servidor (GA4 Measurement Protocol).
-- Negocio: clave secreta de la API de Measurement Protocol de su GA4 (cifrada).
ALTER TABLE "tenants" ADD COLUMN "ga4_api_secret_encrypted" TEXT;
-- trasteros.pro: el `client_id` de GA4 del navegador del alta (solo con «Aceptar todas»).
ALTER TABLE "tenants" ADD COLUMN "signup_ga4_client_id" TEXT;
ALTER TABLE "tenants" ADD COLUMN "signup_ga4_session_id" TEXT;
-- Contratación desde la web: el `client_id` y la sesión de GA4 del navegador.
ALTER TABLE "contracts" ADD COLUMN "ga4_client_id" TEXT;
ALTER TABLE "contracts" ADD COLUMN "ga4_session_id" TEXT;
-- Clave secreta del GA4 de trasteros.pro (cifrada).
ALTER TABLE "platform_website" ADD COLUMN "ga4_api_secret_encrypted" TEXT;

-- Eventos que manda el servidor: uno por destino, evento y clave (la fila es
-- la reserva atómica: nunca se manda dos veces).
CREATE TABLE "ga4_measurement_events" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "destination" TEXT NOT NULL,
  "tenant_id" UUID,
  "event_name" TEXT NOT NULL,
  "dedupe_key" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "session_id" TEXT,
  "params" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "claimed_at" TIMESTAMPTZ(6),
  "sent_at" TIMESTAMPTZ(6),
  "last_error" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "ga4_measurement_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ga4_measurement_events_destination_check" CHECK ("destination" IN ('tenant', 'platform')),
  CONSTRAINT "ga4_measurement_events_status_check"
    CHECK ("status" IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  CONSTRAINT "ga4_measurement_events_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ga4_measurement_events_dedupe_key"
  ON "ga4_measurement_events" ("destination", "event_name", "dedupe_key");
CREATE INDEX "ga4_measurement_events_due_idx"
  ON "ga4_measurement_events" ("status", "next_attempt_at");
CREATE INDEX "ga4_measurement_events_tenant_id_idx" ON "ga4_measurement_events" ("tenant_id");

-- Tabla global: solo el servidor (conexión de administración).
REVOKE ALL ON "ga4_measurement_events" FROM storageos_app;
