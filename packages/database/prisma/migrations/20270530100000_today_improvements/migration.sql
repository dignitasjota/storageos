-- «Hoy» del panel admin: motivo al apartar, reparto de cualquier aviso,
-- resumen personal del día y tendencia diaria.
ALTER TABLE admin_today_snoozes ADD COLUMN reason TEXT;

CREATE TABLE admin_today_assignments (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  super_admin_id UUID NOT NULL REFERENCES super_admins(id) ON DELETE CASCADE,
  label TEXT,
  assigned_by_id UUID REFERENCES super_admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX admin_today_assignments_kind_ref_key ON admin_today_assignments (kind, ref);
CREATE INDEX admin_today_assignments_super_admin_id_idx ON admin_today_assignments (super_admin_id);

ALTER TABLE super_admins
  ADD COLUMN today_summary_hour INTEGER,
  ADD COLUMN today_summary_email BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN today_summary_push BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN today_summary_last_date DATE;

CREATE TABLE admin_today_daily (
  day DATE PRIMARY KEY,
  urgent INTEGER NOT NULL DEFAULT 0,
  seen JSONB NOT NULL DEFAULT '[]',
  current JSONB NOT NULL DEFAULT '[]',
  updated_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

REVOKE ALL ON admin_today_assignments FROM storageos_app;
REVOKE ALL ON admin_today_daily FROM storageos_app;
