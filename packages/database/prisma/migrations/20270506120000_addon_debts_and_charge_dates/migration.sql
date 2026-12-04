-- Extras de los tenants (revisión del catálogo, 2026-12-04).

-- Decisión 9: un extra cancelado con meses sin pagar no se borra. La fila se
-- conserva suspendida (sin función, fuera del MRR y de la capacidad) con la
-- deuda congelada hasta que se cobre o se condone.
ALTER TABLE "tenant_subscription_addons" ADD COLUMN "cancelled_at" TIMESTAMPTZ(6);

-- G1: extras a mano contratados en la prueba (o en solo lectura) que se
-- quedaron sin fecha de cobro al salir de la prueba por Stripe o por un cambio
-- de plan del admin. Empiezan a cobrarse hoy (sin meses atrasados).
UPDATE "tenant_subscription_addons" AS tsa
SET "next_charge_at" = now()
FROM "subscription_addons" AS sa, "tenant_subscriptions" AS ts, "tenants" AS t
WHERE sa."id" = tsa."addon_id"
  AND ts."tenant_id" = tsa."tenant_id"
  AND t."id" = tsa."tenant_id"
  AND NOT sa."is_system"
  AND tsa."suspended_at" IS NULL
  AND tsa."billing_mode" <> 'stripe'
  AND tsa."next_charge_at" IS NULL
  AND ts."billing_mode" NOT IN ('sepa', 'redsys')
  AND ts."status" IN ('active', 'past_due')
  AND t."status" NOT IN ('trial', 'cancelled')
  AND t."deleted_at" IS NULL
  AND NOT t."billing_exempt";

-- Datos anteriores al 03-12: extras con la fecha de cobro dentro de la prueba.
-- La deuda ya contaba desde el fin de la prueba; «Cobrar» registraba el mes de
-- la prueba. Pasan al fin de la prueba.
UPDATE "tenant_subscription_addons" AS tsa
SET "next_charge_at" = t."trial_ended_at"
FROM "subscription_addons" AS sa, "tenants" AS t
WHERE sa."id" = tsa."addon_id"
  AND t."id" = tsa."tenant_id"
  AND NOT sa."is_system"
  AND tsa."billing_mode" <> 'stripe'
  AND t."trial_ended_at" IS NOT NULL
  AND tsa."next_charge_at" < t."trial_ended_at";
