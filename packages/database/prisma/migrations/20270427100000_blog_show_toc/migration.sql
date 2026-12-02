-- Índice «En este artículo» de cada entrada del blog del negocio: se enseña
-- por defecto (con 3 subtítulos o más) y se puede quitar en cada entrada.
ALTER TABLE "blog_posts" ADD COLUMN "show_toc" BOOLEAN NOT NULL DEFAULT true;
