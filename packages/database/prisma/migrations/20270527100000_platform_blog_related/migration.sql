-- Entradas relacionadas elegidas a mano en el blog de TrasterOS (hasta 3), como
-- en el blog de los negocios. Vacío = las 3 últimas publicadas (como hasta ahora).
ALTER TABLE "platform_blog_posts"
  ADD COLUMN "related_post_ids" UUID[] NOT NULL DEFAULT '{}';
