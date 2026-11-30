-- SEO web, fase 1 PR 4 (2026-11-29): página de ciudad propia con un solo local (decisión D1).
-- `false` (por defecto) mantiene la regla de siempre: `/trasteros-en-<ciudad>` y `/<local>`
-- redirigen a la portada. `true` (solo se activa a mano, por negocio, desde el panel admin):
-- la página de la ciudad es la página con reserva, canónica a sí misma, y `/<local>` pasa a 308 a ella.
-- Solo añade la columna: ningún negocio cambia de valor.
ALTER TABLE "tenants" ADD COLUMN "city_page_for_single_facility" BOOLEAN NOT NULL DEFAULT false;
