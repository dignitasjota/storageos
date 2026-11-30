-- Blog de TrasterOS, PR 12 (fase 3 del plan de SEO de las webs): autor visible
-- de la entrada. Opcional: si está vacío no se enseña ninguno.
ALTER TABLE "platform_blog_posts" ADD COLUMN "author_name" TEXT;
