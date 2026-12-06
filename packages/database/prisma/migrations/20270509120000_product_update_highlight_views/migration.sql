-- Novedades: la destacada que cada usuario ya ha visto (antes se recordaba en
-- el navegador, con una clave común a todos los usuarios: en otro dispositivo
-- volvía a salir y en un ordenador compartido el segundo usuario no la veía).
CREATE TABLE product_update_highlight_views (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_update_id UUID NOT NULL REFERENCES product_updates(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX product_update_highlight_views_product_update_id_user_id_key
  ON product_update_highlight_views (product_update_id, user_id);
CREATE INDEX product_update_highlight_views_tenant_id_idx
  ON product_update_highlight_views (tenant_id);
CREATE INDEX product_update_highlight_views_user_id_idx
  ON product_update_highlight_views (user_id);
ALTER TABLE product_update_highlight_views ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON product_update_highlight_views FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON product_update_highlight_views TO storageos_app;
