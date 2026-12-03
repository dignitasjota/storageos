-- Recordatorios de impago: la configuración es un único registro. Con varias
-- lecturas a la vez al arrancar se podían crear varios (`findFirst ?? create`)
-- y cada lectura cogía uno distinto (activado en uno, apagado en otro). Se deja
-- el que estaba activado (o el último cambiado) y se impide que haya más.
DELETE FROM "platform_dunning_settings"
WHERE "id" NOT IN (
  SELECT "id" FROM "platform_dunning_settings"
  ORDER BY "enabled" DESC, "updated_at" DESC, "id" ASC
  LIMIT 1
);

CREATE UNIQUE INDEX "platform_dunning_settings_singleton" ON "platform_dunning_settings" ((true));

-- Recordatorios de impago: desde cuándo está activado el escalado. Los impagos
-- que ya existían al activarlo cuentan sus días desde ese momento (antes, al
-- activarlo, salían los dos recordatorios y la suspensión a la vez).
ALTER TABLE "platform_dunning_settings" ADD COLUMN "enabled_at" TIMESTAMPTZ(6);

UPDATE "platform_dunning_settings" SET "enabled_at" = "updated_at" WHERE "enabled" = true;

-- Pasos estrictamente crecientes (1.er recordatorio < 2.º < suspensión). Los
-- valores guardados iguales se separan un día para que la restricción entre.
UPDATE "platform_dunning_settings"
SET "reminder2_days" = "reminder1_days" + 1
WHERE "reminder2_days" <= "reminder1_days";

UPDATE "platform_dunning_settings"
SET "suspend_days" = "reminder2_days" + 1
WHERE "suspend_days" <= "reminder2_days";
