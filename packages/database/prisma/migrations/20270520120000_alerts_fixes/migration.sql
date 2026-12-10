-- Avisos al administrador: una sola fila de ajustes y reintento de los avisos
-- por chat que no salen.

-- Tres servicios hacían «buscar o crear» a la vez y podían nacer dos filas. Se
-- conserva la que tiene email (o, a igualdad, la tocada la última).
DELETE FROM platform_alert_settings
WHERE id <> (
  SELECT id FROM platform_alert_settings
  ORDER BY (alert_email IS NOT NULL) DESC, updated_at DESC, created_at DESC
  LIMIT 1
);

CREATE UNIQUE INDEX platform_alert_settings_singleton ON platform_alert_settings ((true));

-- Avisos por Telegram/Slack que fallaron y se vuelven a intentar.
CREATE TABLE platform_chat_retries (
  id              UUID        NOT NULL DEFAULT uuid_generate_v7(),
  channel         TEXT        NOT NULL,
  kind            TEXT        NOT NULL,
  body            TEXT        NOT NULL,
  attempts        INTEGER     NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ(6) NOT NULL,
  created_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT platform_chat_retries_pkey PRIMARY KEY (id)
);

CREATE INDEX platform_chat_retries_due_idx ON platform_chat_retries (next_attempt_at);

-- Tabla global de la plataforma: el rol de la app no la toca.
REVOKE ALL ON platform_chat_retries FROM storageos_app;
