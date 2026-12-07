-- Novedades: lo que hace cada usuario con una novedad (abrirla desde su enlace o
-- desde el resumen por correo, pulsar «Ver», «Probar gratis» o «Ver planes»).
-- Una fila por novedad, usuario y tipo: las cifras son de usuarios únicos.
CREATE TABLE product_update_events (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_update_id UUID NOT NULL REFERENCES product_updates(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- open | email | view | trial | plans
  kind TEXT NOT NULL,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX product_update_events_product_update_id_user_id_kind_key
  ON product_update_events (product_update_id, user_id, kind);
CREATE INDEX product_update_events_tenant_id_idx ON product_update_events (tenant_id);
CREATE INDEX product_update_events_product_update_id_kind_idx
  ON product_update_events (product_update_id, kind);
ALTER TABLE product_update_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON product_update_events FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON product_update_events TO storageos_app;

-- Resumen mensual de novedades: cada envío (automático de los días 2 a 5 o
-- «Enviar el resumen ahora») con sus cifras. Global (sin tenant): REVOKE.
CREATE TABLE product_update_digest_runs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  -- Mes resumido (AAAA-MM).
  month TEXT NOT NULL,
  -- auto | manual
  trigger TEXT NOT NULL,
  super_admin_id UUID REFERENCES super_admins(id) ON DELETE SET NULL,
  -- running | done | failed
  status TEXT NOT NULL DEFAULT 'running',
  updates INTEGER NOT NULL DEFAULT 0,
  recipients INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  -- Usuarios que no lo reciben y por qué ({motivo: n}).
  excluded JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  started_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ(6)
);
CREATE INDEX product_update_digest_runs_month_started_at_idx
  ON product_update_digest_runs (month, started_at);
CREATE INDEX product_update_digest_runs_started_at_idx
  ON product_update_digest_runs (started_at);
REVOKE ALL ON product_update_digest_runs FROM storageos_app;
