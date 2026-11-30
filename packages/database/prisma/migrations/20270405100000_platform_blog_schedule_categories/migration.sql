-- Blog de TrasterOS (F4 del plan de SEO de las webs): categorías y publicación
-- programada. La tabla es global y ya tiene REVOKE para storageos_app; añadir
-- columnas no cambia los permisos.

-- Hasta 3 categorías cortas por entrada (las mismas reglas que el blog del negocio).
ALTER TABLE "platform_blog_posts" ADD COLUMN "categories" TEXT[] NOT NULL DEFAULT '{}';

-- Publicación programada: la entrada sigue en borrador hasta esa hora; la publica
-- la tarea `blog.publish-scheduled` (worker). Null = sin programar.
ALTER TABLE "platform_blog_posts" ADD COLUMN "publish_at" TIMESTAMPTZ(6);

CREATE INDEX "platform_blog_posts_publish_at_idx"
  ON "platform_blog_posts" ("publish_at")
  WHERE "publish_at" IS NOT NULL AND "is_published" = false;
