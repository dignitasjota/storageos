-- Propuestas de cuota (arreglos del 2026-12-04, área simulador).
--
--  1. Foto de la propuesta al enviarla (`snapshot`): precios del plan y de los
--     extras con los que se calculó, el cupón con su duración, el desglose y lo
--     que el tenant tenía entonces. Al aceptarla se respetan esos precios y no
--     se da por aceptada sola si el tenant ya tenía lo propuesto.
--  2. Estados nuevos: `expired` (caducada) y `superseded` (sustituida por otra
--     posterior). Las que ya pasaron su fecha sin contestar pasan a caducadas.
--  3. Un solo envío idéntico a la vez (doble clic): lo garantiza un candado en
--     la aplicación; aquí, el índice para buscar las abiertas de un lead.

ALTER TABLE "platform_quote_offers" ADD COLUMN "snapshot" JSONB;

UPDATE "platform_quote_offers"
SET "status" = 'expired',
    "resolved_at" = COALESCE("resolved_at", "expires_at")
WHERE "status" = 'sent'
  AND "expires_at" IS NOT NULL
  AND "expires_at" < now();

CREATE INDEX IF NOT EXISTS "platform_quote_offers_lead_status_idx"
  ON "platform_quote_offers" ("lead_id", "status");
