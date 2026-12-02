-- SEO rev. 2 (M2 de la web del SaaS): fecha del último cambio de lo que enseña
-- la web de TrasterOS (textos de la portada, pie, logo, imagen para redes,
-- título y descripción, formulario de contacto visible). Es el `lastmod` de la
-- portada en el sitemap de trasteros.pro. `updated_at` también cambiaba al
-- guardar cosas que no se ven (ID de Google Analytics, códigos de verificación,
-- email de destino del formulario) y movía la fecha sin motivo.
ALTER TABLE "platform_website" ADD COLUMN "content_updated_at" TIMESTAMPTZ(6);

-- Punto de partida: la última vez que cambió la fila (lo único que se sabía).
UPDATE "platform_website" SET "content_updated_at" = "updated_at";
