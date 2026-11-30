-- Blog del negocio: autor visible y categorías por entrada (SEO F3, 2026-11-30).
-- Solo añade columnas: las entradas existentes quedan sin autor y sin categorías.
ALTER TABLE "blog_posts"
  ADD COLUMN "author_name" TEXT,
  ADD COLUMN "categories" TEXT[] NOT NULL DEFAULT '{}';
