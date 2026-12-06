-- Anuncios del panel admin: destinatarios guardados (arreglos de Comunicación, 2026-12-05).

-- 1. Cada destinatario de un anuncio, reservado ANTES de encolar su correo.
--    El reenvío y la reanudación solo van a los que no están `sent`, y las cifras
--    del historial salen de aquí (el historial de correos se borra a los 180 días).
CREATE TABLE "platform_announcement_recipients" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "announcement_id" UUID NOT NULL,
  "tenant_id" UUID,
  "user_id" UUID,
  "email" TEXT NOT NULL,
  -- Datos con los que se rellenan {empresa} y {nombre} (para reanudar igual).
  "tenant_name" TEXT NOT NULL DEFAULT '',
  "full_name" TEXT,
  -- pending | sent | failed | skipped
  "status" TEXT NOT NULL DEFAULT 'pending',
  -- Motivo de skipped/failed: opted_out | blocked | <error del proveedor>
  "reason" TEXT,
  -- Rondas de envío (0 = el envío; cada reenvío suma uno).
  "round" INTEGER NOT NULL DEFAULT 0,
  -- Un trabajo de la cola lo está enviando desde entonces (evita dos envíos a la vez).
  "claimed_at" TIMESTAMPTZ(6),
  -- Aviso del proveedor: delivered | bounced | failed | complained
  "delivery" TEXT,
  "provider_message_id" TEXT,
  "email_log_id" UUID,
  "sent_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_announcement_recipients_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_announcement_recipients_announcement_id_fkey" FOREIGN KEY ("announcement_id")
    REFERENCES "platform_announcements"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "platform_announcement_recipients_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "platform_announcement_recipients_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "platform_announcement_recipients_email_log_id_fkey" FOREIGN KEY ("email_log_id")
    REFERENCES "platform_email_logs"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "platform_announcement_recipients_unique"
  ON "platform_announcement_recipients" ("announcement_id", "tenant_id", "email");
CREATE INDEX "platform_announcement_recipients_status_idx"
  ON "platform_announcement_recipients" ("announcement_id", "status");
CREATE INDEX "platform_announcement_recipients_provider_message_id_idx"
  ON "platform_announcement_recipients" ("provider_message_id");
REVOKE ALL ON "platform_announcement_recipients" FROM storageos_app;

-- 2. El anuncio: cuándo se fijó su público, quién lo programó, desde cuándo se
--    envía (para reanudar uno atascado) y por qué no salió.
ALTER TABLE "platform_announcements" ADD COLUMN "recipients_resolved_at" TIMESTAMPTZ(6);
ALTER TABLE "platform_announcements" ADD COLUMN "sending_started_at" TIMESTAMPTZ(6);
ALTER TABLE "platform_announcements" ADD COLUMN "scheduled_by_id" UUID;
ALTER TABLE "platform_announcements" ADD COLUMN "last_error" TEXT;
ALTER TABLE "platform_announcements"
  ADD CONSTRAINT "platform_announcements_scheduled_by_id_fkey" FOREIGN KEY ("scheduled_by_id")
  REFERENCES "super_admins"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 3. Los anuncios ya enviados: sus destinatarios salen del historial de correos que
--    aún queda (un destinatario es «sent» si alguno de sus correos no falló).
INSERT INTO "platform_announcement_recipients"
  ("announcement_id", "tenant_id", "email", "status", "reason", "delivery", "provider_message_id",
   "email_log_id", "sent_at", "created_at")
SELECT DISTINCT ON (l."announcement_id", l."recipient")
  l."announcement_id",
  l."tenant_id",
  l."recipient",
  CASE WHEN l."status" = 'failed' THEN 'failed'
       WHEN l."status" = 'suppressed' THEN 'skipped'
       ELSE 'sent' END,
  CASE WHEN l."status" = 'suppressed' THEN 'blocked'
       WHEN l."status" = 'failed' THEN l."error_message" END,
  CASE WHEN l."status" IN ('delivered', 'bounced') THEN l."status" END,
  l."provider_message_id",
  l."id",
  CASE WHEN l."status" NOT IN ('failed', 'suppressed') THEN l."created_at" END,
  l."created_at"
FROM "platform_email_logs" l
WHERE l."announcement_id" IS NOT NULL
ORDER BY l."announcement_id", l."recipient",
  -- El mejor resultado de cada destinatario: entregado > enviado > rebotado > bloqueado > fallido.
  CASE l."status" WHEN 'delivered' THEN 0 WHEN 'sent' THEN 1 WHEN 'bounced' THEN 2
                  WHEN 'suppressed' THEN 3 ELSE 4 END,
  l."created_at" DESC
ON CONFLICT DO NOTHING;

UPDATE "platform_announcements" a
SET "recipients_resolved_at" = COALESCE(a."sent_at", a."updated_at")
WHERE a."status" = 'sent'
  AND EXISTS (SELECT 1 FROM "platform_announcement_recipients" r WHERE r."announcement_id" = a."id");

-- Un anuncio atascado en «Enviando» de antes de esto vuelve a borrador para revisarlo.
UPDATE "platform_announcements"
SET "status" = 'draft',
    "last_error" = 'Se quedó a medias al enviarse (antes del registro de destinatarios). Revisa «Correos enviados» antes de volver a enviarlo.'
WHERE "status" = 'sending';
