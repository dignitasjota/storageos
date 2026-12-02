-- SEO Avanzado conectado con las webs (funcionalidad 6 de la segunda revisión
-- del SEO de las webs).

-- 1) El rastreador separa lo que la web hace a propósito (reserva sin indexar,
--    legales, otro idioma con la canónica española, la web del negocio marcada
--    como no indexable…): no cuenta como incidencia ni avisa.
ALTER TABLE "seo_crawl_issues" ADD COLUMN "intended" BOOLEAN NOT NULL DEFAULT false;

-- 2) Versiones desplegadas ya vistas por el worker (global, una fila por
--    versión: entre réplicas, solo la primera que la inserta encola las
--    comprobaciones).
CREATE TABLE "seo_deploy_versions" (
  "version" TEXT NOT NULL,
  "detected_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  -- Proyectos que se encolaron para comprobar.
  "projects" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "seo_deploy_versions_pkey" PRIMARY KEY ("version")
);
REVOKE ALL ON "seo_deploy_versions" FROM storageos_app;

-- 3) Comprobación corta de cada web vigilada tras cada despliegue (una por
--    proyecto y versión): las páginas pedidas, el mapa del sitio y los
--    problemas frente a la comprobación anterior.
CREATE TABLE "seo_deploy_checks" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID,
  "project_id" UUID NOT NULL,
  "version" TEXT NOT NULL,
  -- queued · running · done · failed
  "status" TEXT NOT NULL DEFAULT 'queued',
  -- Páginas y mapa del sitio (`SeoDeployCheckResult`).
  "results" JSONB,
  -- Problemas frente a la anterior (`SeoDeployProblem[]`).
  "problems" JSONB NOT NULL DEFAULT '[]',
  "error" TEXT,
  "started_at" TIMESTAMPTZ(6),
  "finished_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "seo_deploy_checks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "seo_deploy_checks_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "seo_deploy_checks_project_id_fkey" FOREIGN KEY ("project_id")
    REFERENCES "seo_projects" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "seo_deploy_checks_project_version_key"
  ON "seo_deploy_checks" ("project_id", "version");
CREATE INDEX "seo_deploy_checks_project_idx" ON "seo_deploy_checks" ("project_id", "created_at" DESC);
CREATE INDEX "seo_deploy_checks_tenant_idx" ON "seo_deploy_checks" ("tenant_id");

ALTER TABLE "seo_deploy_checks" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "seo_deploy_checks" FOR ALL TO storageos_app
  USING ("tenant_id" = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK ("tenant_id" = current_setting('app.current_tenant', true)::uuid);
