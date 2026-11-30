-- SEO web F5: H1 propio de las páginas de zona y de ciudad, y título y
-- descripción para Google de la ficha de cada local. Vacíos = los generados.
-- Los textos admiten variables de dato real ({precio_desde}, {horario},
-- {ciudad}, {local}) que la web sustituye al servir la página (F6).
ALTER TABLE "web_area_pages" ADD COLUMN "h1" TEXT;
ALTER TABLE "facilities" ADD COLUMN "seo_title" TEXT;
ALTER TABLE "facilities" ADD COLUMN "seo_description" TEXT;
