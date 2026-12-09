-- Historial de versiones de los textos de los correos automáticos: cada cambio
-- o vuelta al texto de serie guarda el texto que se sustituye, para restaurarlo.
-- Tabla global (sin tenant): el rol de la app no la ve.
CREATE TABLE "platform_email_template_versions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "super_admin_id" UUID,
  "replaced_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_email_template_versions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "platform_email_template_versions_code_replaced_at_idx"
  ON "platform_email_template_versions" ("code", "replaced_at" DESC);
REVOKE ALL ON "platform_email_template_versions" FROM storageos_app;
