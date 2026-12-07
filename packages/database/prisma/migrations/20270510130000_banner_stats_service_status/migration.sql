-- Banners: aviso automático desde «Estado del servicio» y cifras de cada banner
-- (mejoras de «Comunicación», 2026-12-07).

-- 1) Banner automático de una incidencia: al publicar «funcionamiento
--    degradado» o «incidencia» en Estado del servicio sale un banner a todos
--    los tenants, ligado a la incidencia, y se retira al volver a «todo bien».
--    `source` = 'manual' (lo crea el super admin) o 'service_status'.
ALTER TABLE "platform_banners"
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN "service_incident_id" UUID;
ALTER TABLE "platform_banners"
  ADD CONSTRAINT "platform_banners_service_incident_id_fkey" FOREIGN KEY ("service_incident_id")
    REFERENCES "platform_service_incidents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- Un solo banner por incidencia (reserva atómica si dos super admins publican a la vez).
CREATE UNIQUE INDEX "platform_banners_service_incident_key"
  ON "platform_banners" ("service_incident_id");

-- Quien publica el estado puede no querer el banner (se avisa solo en Soporte).
ALTER TABLE "platform_service_status"
  ADD COLUMN "show_banner" BOOLEAN NOT NULL DEFAULT true;

-- 2) Cifras de cada banner: quién lo ha visto y quién ha pulsado su enlace,
--    una fila por banner y usuario (únicos por usuario). Las fechas de la
--    última vez permiten contar solo desde el último cambio del texto, igual
--    que los cierres.
CREATE TABLE "platform_banner_views" (
  "banner_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "first_clicked_at" TIMESTAMPTZ(6),
  "last_clicked_at" TIMESTAMPTZ(6),
  "clicks" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "platform_banner_views_pkey" PRIMARY KEY ("banner_id", "user_id"),
  CONSTRAINT "platform_banner_views_banner_id_fkey" FOREIGN KEY ("banner_id")
    REFERENCES "platform_banners"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "platform_banner_views_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "platform_banner_views_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "platform_banner_views_tenant_idx" ON "platform_banner_views" ("tenant_id");
CREATE INDEX "platform_banner_views_user_idx" ON "platform_banner_views" ("user_id");

ALTER TABLE "platform_banner_views" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "platform_banner_views";
CREATE POLICY tenant_isolation ON "platform_banner_views" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
