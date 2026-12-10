-- Qué avisos quiere cada usuario por cada canal (push; más adelante Telegram).
-- Vacío = los valores por defecto, que son lo que ya llegaba al móvil.
ALTER TABLE "users" ADD COLUMN "notification_prefs" JSONB NOT NULL DEFAULT '{}';
