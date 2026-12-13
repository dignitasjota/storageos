-- Estado del servicio: cronología de cada incidencia, correo opcional a los
-- propietarios, página pública y mantenimientos programados.

-- 1. Cada publicación de una incidencia (`ok` es la de «resuelto»).
CREATE TABLE platform_service_incident_updates (
  id              UUID NOT NULL DEFAULT uuid_generate_v7(),
  incident_id     UUID NOT NULL,
  status          TEXT NOT NULL,
  message         TEXT,
  created_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  created_by_name TEXT,
  CONSTRAINT platform_service_incident_updates_pkey PRIMARY KEY (id),
  CONSTRAINT platform_service_incident_updates_status_check
    CHECK (status IN ('ok', 'degraded', 'incident')),
  CONSTRAINT platform_service_incident_updates_incident_id_fkey FOREIGN KEY (incident_id)
    REFERENCES platform_service_incidents(id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX platform_service_incident_updates_incident_idx
  ON platform_service_incident_updates (incident_id, created_at);
REVOKE ALL ON platform_service_incident_updates FROM storageos_app;

-- Las incidencias que ya había: su mensaje al empezar y, si terminó, el cierre.
INSERT INTO platform_service_incident_updates (incident_id, status, message, created_at, created_by_name)
SELECT id, status, message, started_at, created_by_name FROM platform_service_incidents;
INSERT INTO platform_service_incident_updates (incident_id, status, created_at)
SELECT id, 'ok', resolved_at FROM platform_service_incidents WHERE resolved_at IS NOT NULL;

-- 2. Correo a los propietarios (una vez al abrir y otra al resolver) y si sale
--    en la página pública. Las ya resueltas se escribieron para los clientes,
--    no para cualquiera: no se publican.
ALTER TABLE platform_service_incidents
  ADD COLUMN is_public            BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN opened_email_at      TIMESTAMPTZ(6),
  ADD COLUMN opened_email_count   INTEGER,
  ADD COLUMN resolved_email_at    TIMESTAMPTZ(6),
  ADD COLUMN resolved_email_count INTEGER;
UPDATE platform_service_incidents SET is_public = false WHERE resolved_at IS NOT NULL;

-- 3. Mantenimientos programados.
CREATE TABLE platform_maintenances (
  id              UUID NOT NULL DEFAULT uuid_generate_v7(),
  message         TEXT NOT NULL,
  announce_from   TIMESTAMPTZ(6) NOT NULL,
  starts_at       TIMESTAMPTZ(6) NOT NULL,
  ends_at         TIMESTAMPTZ(6) NOT NULL,
  cancelled_at    TIMESTAMPTZ(6),
  created_by_name TEXT,
  created_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT platform_maintenances_pkey PRIMARY KEY (id),
  CONSTRAINT platform_maintenances_window_check
    CHECK (ends_at > starts_at AND announce_from <= starts_at)
);
CREATE INDEX platform_maintenances_ends_idx ON platform_maintenances (ends_at);
REVOKE ALL ON platform_maintenances FROM storageos_app;

-- 4. Sus banners: uno antes (`before`) y otro mientras dura (`during`).
ALTER TABLE platform_banners
  ADD COLUMN maintenance_id    UUID,
  ADD COLUMN maintenance_phase TEXT;
ALTER TABLE platform_banners
  ADD CONSTRAINT platform_banners_maintenance_id_fkey FOREIGN KEY (maintenance_id)
    REFERENCES platform_maintenances(id) ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX platform_banners_maintenance_key
  ON platform_banners (maintenance_id, maintenance_phase);
