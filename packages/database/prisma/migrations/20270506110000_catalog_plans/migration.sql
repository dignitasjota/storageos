-- Revisión de «Planes» del panel admin (2026-12-04).

-- 1. La descripción del plan se pedía en el formulario y no se guardaba.
ALTER TABLE "subscription_plans" ADD COLUMN "description" TEXT;

-- 2. Funciones de los planes de serie: manda lo editado en el panel. El
--    arranque de cada despliegue solo añade a su plan las funciones nuevas del
--    código, una vez; para saber cuáles son nuevas guarda las que ya sembró.
--    Hasta hoy el arranque reescribía las funciones en cada despliegue, así que
--    lo guardado coincide con el código de ahora: se marcan como sembradas.
ALTER TABLE "subscription_plans"
  ADD COLUMN "seeded_features" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "subscription_plans" SET "seeded_features" = ARRAY[
  'rent_increases', 'insurance', 'access_control', 'automations', 'collections',
  'business_reminders'
]::TEXT[] WHERE "slug" = 'starter';

UPDATE "subscription_plans" SET "seeded_features" = ARRAY[
  'ai_assistant', 'sepa', 'bank_reconciliation', 'rent_increases', 'insurance',
  'access_control', 'automations', 'custom_domain', 'collections', 'cameras',
  'branded_panel', 'business_reminders'
]::TEXT[] WHERE "slug" = 'pro';

UPDATE "subscription_plans" SET "seeded_features" = ARRAY[
  'ai_assistant', 'sepa', 'bank_reconciliation', 'rent_increases', 'insurance',
  'access_control', 'automations', 'custom_domain', 'collections', 'cameras',
  'branded_panel', 'multi_owner', 'business_reminders'
]::TEXT[] WHERE "slug" = 'administrador';
