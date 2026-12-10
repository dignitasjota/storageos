-- Mejoras de «Alertas al admin»: qué aviso va por cada canal, horas de
-- silencio, recordatorios y «resuelto», historial con autor, lo nuevo desde el
-- aviso anterior y vigilancia de la IA del asistente.

ALTER TABLE platform_alert_settings
  -- Casillas desmarcadas de la tabla «aviso × canal»: {"daily": ["telegram"]}.
  -- Vacío = llega lo mismo que antes.
  ADD COLUMN channels_off             JSONB   NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN quiet_enabled            BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN quiet_start              TEXT    NOT NULL DEFAULT '22:00',
  ADD COLUMN quiet_end                TEXT    NOT NULL DEFAULT '08:00',
  -- NULL = cada aviso con su ritmo; 0 = sin recordatorios.
  ADD COLUMN reminder_hours           INTEGER,
  ADD COLUMN resolved_notices_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN business_instant_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN business_instant_since   TIMESTAMPTZ(6);

ALTER TABLE platform_alert_logs
  ADD COLUMN target      TEXT,
  ADD COLUMN author_name TEXT;

-- La dirección de los correos ya anotados iba al final del resumen.
UPDATE platform_alert_logs
SET target = lower(regexp_replace(summary, '^.* → ', ''))
WHERE channel = 'email' AND summary LIKE '% → %@%';

CREATE INDEX platform_alert_logs_target_idx
  ON platform_alert_logs (channel, target, created_at DESC);

-- Problemas abiertos (sistema, correo saliente, IA): al cerrarse se borran.
CREATE TABLE platform_alert_incidents (
  key              TEXT           NOT NULL,
  alert_type       TEXT           NOT NULL,
  title            TEXT           NOT NULL,
  opened_at        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  last_notified_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT platform_alert_incidents_pkey PRIMARY KEY (key)
);

-- Avisos que esperan a que terminen las horas de silencio.
CREATE TABLE platform_alert_held (
  id         UUID           NOT NULL DEFAULT uuid_generate_v7(),
  channel    TEXT           NOT NULL,
  kind       TEXT           NOT NULL,
  payload    JSONB          NOT NULL,
  release_at TIMESTAMPTZ(6) NOT NULL,
  attempts   INTEGER        NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT platform_alert_held_pkey PRIMARY KEY (id)
);
CREATE INDEX platform_alert_held_due_idx ON platform_alert_held (release_at);

-- Foto de cada aviso periódico, para decir qué es nuevo y cuánto ha cambiado.
CREATE TABLE platform_alert_snapshots (
  kind       TEXT           NOT NULL,
  day        DATE           NOT NULL,
  data       JSONB          NOT NULL,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT platform_alert_snapshots_pkey PRIMARY KEY (kind, day)
);

-- Cómo le va a la IA del asistente con la clave de la plataforma.
CREATE TABLE platform_ai_health (
  key           TEXT           NOT NULL,
  last_ok_at    TIMESTAMPTZ(6),
  last_error_at TIMESTAMPTZ(6),
  last_error    TEXT,
  failing_since TIMESTAMPTZ(6),
  failure_count INTEGER        NOT NULL DEFAULT 0,
  permanent     BOOLEAN        NOT NULL DEFAULT false,
  CONSTRAINT platform_ai_health_pkey PRIMARY KEY (key)
);

-- Tablas globales de la plataforma: el rol de la app no las toca.
REVOKE ALL ON platform_alert_incidents FROM storageos_app;
REVOKE ALL ON platform_alert_held FROM storageos_app;
REVOKE ALL ON platform_alert_snapshots FROM storageos_app;
REVOKE ALL ON platform_ai_health FROM storageos_app;
