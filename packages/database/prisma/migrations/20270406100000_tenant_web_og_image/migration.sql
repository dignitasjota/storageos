-- Imagen para redes (Open Graph) de la web pública del tenant (clave en el bucket
-- público; null = la imagen generada con su nombre, color y logo). SEO web F9.
ALTER TABLE "tenants" ADD COLUMN "web_og_image_key" TEXT;
