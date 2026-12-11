-- Tipos de evento que faltaban: área de clientes, 2FA y PIN del equipo, sesión
-- recuperada del panel admin y claves de API no válidas.
ALTER TYPE "security_event_type" ADD VALUE IF NOT EXISTS 'portal_login_failed';
ALTER TYPE "security_event_type" ADD VALUE IF NOT EXISTS 'two_factor_failed';
ALTER TYPE "security_event_type" ADD VALUE IF NOT EXISTS 'session_recovered';
ALTER TYPE "security_event_type" ADD VALUE IF NOT EXISTS 'api_key_invalid';

-- Filtro por IP de la lista y recuento por IP de las alertas.
CREATE INDEX "security_events_ip_address_occurred_at_idx"
  ON "security_events" ("ip_address", "occurred_at" DESC);

-- Las IP bloqueadas se guardan en su forma canónica (una IPv6 escrita sin
-- comprimir no casaba nunca). Si dos filas quedan iguales, se conserva la que
-- dura más.
WITH normalized AS (
  SELECT "id",
         row_number() OVER (
           PARTITION BY regexp_replace(host("value"::inet), '^::ffff:(?=[0-9]+\.)', '')
           ORDER BY "expires_at" DESC NULLS FIRST, "created_at" DESC
         ) AS position
  FROM "security_blocks"
  WHERE "kind" = 'ip'
)
DELETE FROM "security_blocks" b
USING normalized n
WHERE b."id" = n."id" AND n.position > 1;

UPDATE "security_blocks"
SET "value" = regexp_replace(host("value"::inet), '^::ffff:(?=[0-9]+\.)', '')
WHERE "kind" = 'ip';
