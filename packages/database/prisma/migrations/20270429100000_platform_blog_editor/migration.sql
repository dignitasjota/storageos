-- Blog de trasteros.pro con el editor y las llamadas a la acción del blog de
-- los negocios.

-- Índice «En este artículo» de cada entrada: se enseña por defecto (con 3
-- subtítulos o más) y se puede quitar en cada entrada.
ALTER TABLE "platform_blog_posts" ADD COLUMN "show_toc" BOOLEAN NOT NULL DEFAULT true;

-- Ajustes del blog: la tarjeta del final de todas las entradas y la barra fija
-- del móvil. NULL = los de por defecto (tarjeta «Prueba TrasterOS 30 días
-- gratis» → /register, barra apagada).
ALTER TABLE "platform_website" ADD COLUMN "blog_settings" JSONB;

-- Clics en las llamadas a la acción de cada entrada, por día (medición propia,
-- sin datos personales: solo el recuento). Global, solo administración.
CREATE TABLE "platform_blog_cta_clicks" (
    "post_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "platform_blog_cta_clicks_pkey" PRIMARY KEY ("post_id", "day"),
    CONSTRAINT "platform_blog_cta_clicks_post_id_fkey" FOREIGN KEY ("post_id")
        REFERENCES "platform_blog_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "platform_blog_cta_clicks_day_idx" ON "platform_blog_cta_clicks"("day");

REVOKE ALL ON "platform_blog_cta_clicks" FROM storageos_app;
