-- SEO web M11: fecha del último cambio de lo que enseña la web de un negocio
-- (ajustes de la web, marca, textos, preguntas frecuentes, páginas de zona).
-- Es el `lastmod` del sitemap de su dominio, junto con las fechas de sus
-- locales, tamaños y trasteros. Hasta ahora se usaba `tenants.updated_at`, que
-- cambia con cualquier tarea (informes, avisos…), no solo con la web.
ALTER TABLE "tenants" ADD COLUMN "web_content_updated_at" TIMESTAMPTZ(6);

-- Punto de partida: la última vez que cambió la fila del negocio (lo único que
-- se sabía hasta ahora).
UPDATE "tenants" SET "web_content_updated_at" = "updated_at";
