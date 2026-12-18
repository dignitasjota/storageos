-- Versiones del programa del gateway, sus binarios firmados y el estado de cada equipo.

CREATE TABLE gateway_releases (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  version TEXT NOT NULL UNIQUE,
  notes TEXT,
  -- null = aún sin publicar; 'testing' = solo el grupo de pruebas; 'stable' = todos.
  channel TEXT CHECK (channel IN ('testing', 'stable')),
  published_at TIMESTAMPTZ(6),
  published_by_id UUID,
  -- Cuando se comprobaron los binarios subidos; antes no se puede publicar.
  uploaded_at TIMESTAMPTZ(6),
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE TABLE gateway_release_files (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  release_id UUID NOT NULL REFERENCES gateway_releases(id) ON DELETE CASCADE,
  arch TEXT NOT NULL CHECK (arch IN ('arm64', 'armv7', 'amd64')),
  storage_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  signature TEXT NOT NULL,
  UNIQUE (release_id, arch)
);

-- Globales: solo las usa la conexión de administración.
REVOKE ALL ON gateway_releases FROM storageos_app;
REVOKE ALL ON gateway_release_files FROM storageos_app;

ALTER TABLE gateways
  ADD COLUMN arch TEXT,
  ADD COLUMN update_channel TEXT NOT NULL DEFAULT 'stable'
    CHECK (update_channel IN ('stable', 'testing', 'paused')),
  -- Resultado de la última actualización: {version, ok, error, at}.
  ADD COLUMN last_update JSONB,
  -- Versiones con las que volvió atrás: no se le vuelven a ofrecer.
  ADD COLUMN failed_versions TEXT[] NOT NULL DEFAULT '{}',
  -- Avisos dados una vez por episodio.
  ADD COLUMN offline_notified_at TIMESTAMPTZ(6),
  ADD COLUMN disk_notified_at TIMESTAMPTZ(6);
