-- Blog de TrasterOS, PR 12 (fase 3 del plan de SEO de las webs): al cambiar la
-- dirección de una entrada publicada, la antigua responde 308 a la nueva.
-- Tabla global (sin tenant): solo la usa la conexión de administración.

CREATE TABLE "platform_blog_slug_redirects" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "old_slug" TEXT NOT NULL,
  "target_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_blog_slug_redirects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_blog_slug_redirects_target_id_fkey" FOREIGN KEY ("target_id")
    REFERENCES "platform_blog_posts" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "platform_blog_slug_redirects_old_slug_key"
  ON "platform_blog_slug_redirects" ("old_slug");
CREATE INDEX "platform_blog_slug_redirects_target_idx"
  ON "platform_blog_slug_redirects" ("target_id");

REVOKE ALL ON "platform_blog_slug_redirects" FROM storageos_app;
