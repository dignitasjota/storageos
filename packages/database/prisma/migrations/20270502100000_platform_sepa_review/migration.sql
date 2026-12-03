-- Revisión de «Cuenta SEPA» y «Remesas SEPA» de la plataforma (2026-12).

-- 1. Solo un adeudo PENDIENTE bloquea volver a domiciliar el mismo periodo.
--    Un adeudo cobrado cuyo periodo vuelve a ser el fin de periodo (tras una
--    devolución fuera de orden) significa que ese periodo se debe otra vez:
--    antes dejaba al tenant fuera de todas las remesas para siempre.
DROP INDEX IF EXISTS "platform_sepa_remittance_items_live_period";
CREATE UNIQUE INDEX "platform_sepa_remittance_items_live_period"
  ON "platform_sepa_remittance_items" ("tenant_id", "period_covered")
  WHERE "item_status" = 'pending';

-- 2. Cada adeudo: cuántas cuotas cubre (las vencidas van juntas, tope 3), en
--    cuántas aplica el cupón, su detalle (fecha e importe de cada cuota), por
--    qué se quitó de la remesa y si el tenant estaba en solo lectura.
ALTER TABLE "platform_sepa_remittance_items"
  ADD COLUMN "periods" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "coupon_periods" INTEGER,
  ADD COLUMN "installments" JSONB,
  ADD COLUMN "removed_reason" TEXT,
  ADD COLUMN "from_read_only" BOOLEAN NOT NULL DEFAULT false;

-- 3. Un solo mandato activo por tenant (antes solo en código: varias firmas a
--    la vez dejaban varios activos). Se queda el más reciente.
UPDATE "platform_sepa_mandates" m
   SET "status" = 'cancelled'
 WHERE m."status" = 'active'
   AND EXISTS (
     SELECT 1 FROM "platform_sepa_mandates" n
      WHERE n."tenant_id" = m."tenant_id"
        AND n."status" = 'active'
        AND (n."created_at" > m."created_at" OR (n."created_at" = m."created_at" AND n."id" > m."id"))
   );
CREATE UNIQUE INDEX "platform_sepa_mandates_one_active"
  ON "platform_sepa_mandates" ("tenant_id")
  WHERE "status" = 'active';

-- Cuenta con la que se firmó (antes se leía del usuario al generar el PDF) y
-- quién y cuándo canceló el mandato.
ALTER TABLE "platform_sepa_mandates"
  ADD COLUMN "signer_email" TEXT,
  ADD COLUMN "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN "cancelled_by" TEXT;
UPDATE "platform_sepa_mandates" m
   SET "signer_email" = u."email"
  FROM "users" u
 WHERE u."id" = m."signer_user_id" AND m."signer_email" IS NULL;

-- 4. Ajustes del acreedor: un solo registro de verdad, y cuándo cambiaron los
--    datos que van en el fichero (para avisar de remesas desactualizadas sin
--    falsos positivos al tocar otros ajustes).
DELETE FROM "platform_sepa_settings" s
 WHERE EXISTS (
   SELECT 1 FROM "platform_sepa_settings" t
    WHERE t."updated_at" > s."updated_at" OR (t."updated_at" = s."updated_at" AND t."id" > s."id")
 );
ALTER TABLE "platform_sepa_settings"
  ADD COLUMN "singleton" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "creditor_changed_at" TIMESTAMPTZ(6),
  ADD CONSTRAINT "platform_sepa_settings_singleton_check" CHECK ("singleton");
CREATE UNIQUE INDEX "platform_sepa_settings_singleton_key" ON "platform_sepa_settings" ("singleton");
UPDATE "platform_sepa_settings" SET "creditor_changed_at" = "updated_at";

-- 5. Remesa: el fichero cambió después de generarse (se quitó un adeudo).
ALTER TABLE "platform_sepa_remittances"
  ADD COLUMN "file_changed_at" TIMESTAMPTZ(6);

-- 6. Suscripción fuera de las remesas: tras la segunda devolución seguida no
--    se vuelve a domiciliar hasta que el super admin lo reactive.
ALTER TABLE "tenant_subscriptions"
  ADD COLUMN "sepa_excluded_at" TIMESTAMPTZ(6),
  ADD COLUMN "sepa_excluded_reason" TEXT;
