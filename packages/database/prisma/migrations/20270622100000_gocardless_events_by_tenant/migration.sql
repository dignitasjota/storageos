-- Avisos de GoCardless anotados por negocio: el id de un evento solo descarta
-- repetidos del mismo negocio.
--
-- Aditiva: `processed_gocardless_events` se conserva. Guarda los avisos
-- anteriores al despliegue (se siguen consultando para no repetirlos) y la
-- limpieza diaria la deja vacía a los 30 días.
CREATE TABLE "gocardless_tenant_events" (
    "tenant_id" UUID NOT NULL,
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "gocardless_tenant_events_pkey" PRIMARY KEY ("tenant_id", "event_id"),
    CONSTRAINT "gocardless_tenant_events_tenant_id_fkey" FOREIGN KEY ("tenant_id")
        REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "gocardless_tenant_events_received_at_idx"
    ON "gocardless_tenant_events" ("received_at");

ALTER TABLE "gocardless_tenant_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "gocardless_tenant_events" FOR ALL TO storageos_app
    USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
    WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "gocardless_tenant_events" TO storageos_app;
