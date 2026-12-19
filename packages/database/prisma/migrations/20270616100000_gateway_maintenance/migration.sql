-- Mantenimiento a distancia de los gateways: sesiones de túnel WireGuard abiertas bajo
-- demanda por un super admin, con motivo y caducidad.

CREATE TABLE gateway_maintenance_sessions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  gateway_id UUID NOT NULL REFERENCES gateways(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  opened_by_id UUID REFERENCES super_admins(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  -- Hueco de direcciones del túnel (gateway = par, técnico = siguiente).
  slot INTEGER NOT NULL CHECK (slot >= 0 AND slot < 32000),
  gateway_address TEXT NOT NULL,
  technician_address TEXT NOT NULL,
  -- Solo claves públicas: la privada del técnico se entrega una vez y no se guarda;
  -- la del gateway no sale nunca del equipo.
  technician_public_key TEXT NOT NULL,
  gateway_public_key TEXT,
  -- Clave SSH autorizada (la de quien la abrió, copiada al abrir).
  ssh_public_key TEXT NOT NULL,
  -- Clave de host del sshd del túnel, para known_hosts.
  ssh_host_key TEXT,
  expires_at TIMESTAMPTZ(6) NOT NULL,
  ready_at TIMESTAMPTZ(6),
  not_ready_notified_at TIMESTAMPTZ(6),
  closed_at TIMESTAMPTZ(6),
  closed_reason TEXT CHECK (closed_reason IN
    ('expired', 'closed_by_admin', 'closed_by_cloud', 'gateway_error', 'gateway_removed')),
  close_error TEXT,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

-- Una sesión abierta por gateway y un hueco no se reparte dos veces a la vez.
CREATE UNIQUE INDEX gateway_maintenance_open_gateway
  ON gateway_maintenance_sessions (gateway_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX gateway_maintenance_open_slot
  ON gateway_maintenance_sessions (slot) WHERE closed_at IS NULL;
CREATE INDEX gateway_maintenance_gateway_created
  ON gateway_maintenance_sessions (gateway_id, created_at DESC);

-- Global: solo la usa la conexión de administración.
REVOKE ALL ON gateway_maintenance_sessions FROM storageos_app;

-- Clave pública SSH de cada super admin, para entrar en los gateways.
ALTER TABLE super_admins ADD COLUMN ssh_public_key TEXT;
