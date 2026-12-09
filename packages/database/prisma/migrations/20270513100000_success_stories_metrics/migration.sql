-- Casos de éxito, PR 2: cifras calculadas con los datos del centro, franja en
-- la portada de trasteros.pro y medición de cada caso.

ALTER TABLE "platform_success_stories"
  -- Centro (tenant) del que salen las cifras calculadas. Sin él, no se calcula.
  ADD COLUMN "tenant_id" UUID,
  -- Franja de la portada de trasteros.pro: un caso a la vez (índice de abajo).
  ADD COLUMN "featured_on_home" BOOLEAN NOT NULL DEFAULT false,
  -- Último cálculo (propuestas): { tenantId, calculatedAt, values: [{ key, value, base }] }.
  -- Solo agregados; nunca datos de un inquilino.
  ADD COLUMN "computed_metrics" JSONB,
  -- Día de los datos de las cifras calculadas publicadas («datos de diciembre de 2026»).
  ADD COLUMN "metrics_as_of" DATE;

ALTER TABLE "platform_success_stories"
  ADD CONSTRAINT "platform_success_stories_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "platform_success_stories_tenant_idx" ON "platform_success_stories" ("tenant_id");

-- Como mucho un caso destacado en la portada.
CREATE UNIQUE INDEX "platform_success_stories_one_featured"
  ON "platform_success_stories" ((true)) WHERE "featured_on_home";

-- Medición de cada caso: solo el recuento del día (sin datos de quien visita).
CREATE TABLE "platform_success_story_stats" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "story_id" UUID NOT NULL,
  "day" DATE NOT NULL,
  "visits" INTEGER NOT NULL DEFAULT 0,
  "demo_clicks" INTEGER NOT NULL DEFAULT 0,
  "trial_clicks" INTEGER NOT NULL DEFAULT 0,
  "website_clicks" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "platform_success_story_stats_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_success_story_stats_story_id_fkey" FOREIGN KEY ("story_id")
    REFERENCES "platform_success_stories" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "platform_success_story_stats_story_day_key"
  ON "platform_success_story_stats" ("story_id", "day");

REVOKE ALL ON "platform_success_story_stats" FROM storageos_app;
