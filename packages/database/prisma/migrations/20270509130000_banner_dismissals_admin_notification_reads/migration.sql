-- Banners de la plataforma y notificaciones del super admin (revisión de «Comunicación», 2026-12-05).

-- 1) Versión del contenido de cada banner: cambia solo cuando cambia lo que se
--    lee (texto, nivel o enlace) o cuando el admin pide volver a enseñarlo. Un
--    banner cerrado se vuelve a ver si su contenido es posterior al cierre.
ALTER TABLE "platform_banners"
  ADD COLUMN "content_updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();
UPDATE "platform_banners" SET "content_updated_at" = "updated_at";

-- 2) Cierres por usuario, guardados en el servidor (antes, un solo valor por
--    navegador: cerrar uno escondía todos y se compartía entre usuarios).
CREATE TABLE "platform_banner_dismissals" (
  "banner_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "dismissed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_banner_dismissals_pkey" PRIMARY KEY ("banner_id", "user_id"),
  CONSTRAINT "platform_banner_dismissals_banner_id_fkey" FOREIGN KEY ("banner_id")
    REFERENCES "platform_banners"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "platform_banner_dismissals_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "platform_banner_dismissals_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "platform_banner_dismissals_user_idx" ON "platform_banner_dismissals" ("user_id");
CREATE INDEX "platform_banner_dismissals_tenant_idx" ON "platform_banner_dismissals" ("tenant_id");

ALTER TABLE "platform_banner_dismissals" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "platform_banner_dismissals";
CREATE POLICY tenant_isolation ON "platform_banner_dismissals" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);

-- 3) Notificaciones del super admin leídas por persona (antes, un solo
--    `read_at`: si uno las leía, quedaban leídas para todo el equipo).
CREATE TABLE "super_admin_notification_reads" (
  "notification_id" UUID NOT NULL,
  "super_admin_id" UUID NOT NULL,
  "read_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "super_admin_notification_reads_pkey" PRIMARY KEY ("notification_id", "super_admin_id"),
  CONSTRAINT "super_admin_notification_reads_notification_id_fkey" FOREIGN KEY ("notification_id")
    REFERENCES "super_admin_notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "super_admin_notification_reads_super_admin_id_fkey" FOREIGN KEY ("super_admin_id")
    REFERENCES "super_admins"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "super_admin_notification_reads_admin_idx"
  ON "super_admin_notification_reads" ("super_admin_id");
REVOKE ALL ON "super_admin_notification_reads" FROM storageos_app;

-- Lo ya leído queda leído para quien podía verlo: los avisos del equipo, para
-- todos los administradores que no son comerciales; los personales, para su
-- destinatario. Así no se vuelve a encender el contador a nadie.
INSERT INTO "super_admin_notification_reads" ("notification_id", "super_admin_id", "read_at")
SELECT n."id", s."id", n."read_at"
FROM "super_admin_notifications" n
JOIN "super_admins" s
  ON (n."recipient_id" IS NULL AND s."role" <> 'sales') OR n."recipient_id" = s."id"
WHERE n."read_at" IS NOT NULL
ON CONFLICT DO NOTHING;

-- La columna `read_at` queda sin uso (se conserva el dato).
COMMENT ON COLUMN "super_admin_notifications"."read_at" IS
  'Obsoleta desde 2026-12-05: lo leído va por persona en super_admin_notification_reads.';

-- 4) Público por situación del tenant: «Activos» (estado del tenant) pasa a
--    tres situaciones. Un banner guardado con «Activos» sigue llegando a los
--    mismos tenants que antes: los que están al día, los que tienen un pago
--    pendiente y los que están en solo lectura (decisión del dueño, 2026-12-06).
UPDATE "platform_banners"
SET "statuses" = ARRAY(
  SELECT DISTINCT s FROM unnest(
    array_remove("statuses", 'active') || ARRAY['active', 'past_due', 'read_only']::text[]
  ) AS s
  ORDER BY s
)
WHERE 'active' = ANY("statuses");

-- 5) Un banner guardado con «En prueba» llega también a la prueba vencida sin
--    pagar (situación «Solo lectura»): sus avisos («elige tu plan»…) le siguen
--    sirviendo (decisión del dueño, 2026-12-06). Antes no le llegaba: al vencer,
--    el tenant pasa a «active» con la suscripción «expired».
UPDATE "platform_banners"
SET "statuses" = array_append("statuses", 'read_only')
WHERE 'trial' = ANY("statuses") AND NOT ('read_only' = ANY("statuses"));
