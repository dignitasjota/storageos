-- Última copia de seguridad de cada clase. La escribe el servicio `backup` con el
-- rol administrador y la lee la vigilancia del sistema para avisar.
-- Tabla global (sin RLS): el rol de la aplicación no la toca.
CREATE TABLE backup_status (
  kind              TEXT PRIMARY KEY CHECK (kind IN ('database', 'files')),
  last_attempt_at   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  last_success_at   TIMESTAMPTZ(6),
  last_size_bytes   BIGINT,
  last_object_count INTEGER,
  last_object       TEXT,
  last_error        TEXT
);

REVOKE ALL ON backup_status FROM storageos_app;
