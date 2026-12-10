-- Historial de versiones del blog de trasteros.pro: cada guardado que cambia el
-- contenido conserva cómo estaba antes. Global, solo administración.
CREATE TABLE "platform_blog_post_versions" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "post_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "excerpt" TEXT,
    "content_markdown" TEXT NOT NULL,
    "seo_title" TEXT,
    "seo_description" TEXT,
    "cover_image_alt" TEXT,
    "author_name" TEXT,
    "categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "show_toc" BOOLEAN NOT NULL DEFAULT true,
    "was_published" BOOLEAN NOT NULL DEFAULT false,
    "saved_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "platform_blog_post_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "platform_blog_post_versions_post_id_fkey" FOREIGN KEY ("post_id")
        REFERENCES "platform_blog_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "platform_blog_post_versions_post_idx"
    ON "platform_blog_post_versions"("post_id", "created_at" DESC);

REVOKE ALL ON "platform_blog_post_versions" FROM storageos_app;
