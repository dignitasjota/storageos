-- Columnas aditivas y sin relleno: la versión anterior del API las ignora.
-- family_id: inicio de sesión del que sale cada renovación (null = la propia fila).
-- app_active_at: última actividad en la app instalada; solo con valor el
-- servidor aplica el bloqueo por inactividad.
ALTER TABLE "sessions" ADD COLUMN "family_id" UUID;
ALTER TABLE "sessions" ADD COLUMN "app_active_at" TIMESTAMPTZ(6);
