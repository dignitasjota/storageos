-- Aviso de renovación a quien paga la suscripción a mano: N días antes de que
-- venza el periodo pagado, un correo con lo que toca pagar y cómo pagarlo.
-- Configuración (un único registro) y registro de cada aviso (uno por tenant y
-- periodo). Tablas globales: no las lee el rol de la aplicación.
CREATE TABLE "platform_renewal_notice_settings" (
  "id"          UUID NOT NULL DEFAULT uuid_generate_v7(),
  "enabled"     BOOLEAN NOT NULL DEFAULT false,
  "days_before" INTEGER NOT NULL DEFAULT 7,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_renewal_notice_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_renewal_notice_settings_days_check" CHECK ("days_before" BETWEEN 1 AND 30)
);

CREATE UNIQUE INDEX "platform_renewal_notice_settings_singleton"
  ON "platform_renewal_notice_settings" ((true));

CREATE TABLE "platform_renewal_notices" (
  "id"          UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id"   UUID NOT NULL,
  "period_end"  TIMESTAMPTZ(6) NOT NULL,
  "amount"      DECIMAL(12, 2) NOT NULL DEFAULT 0,
  "recipients"  INTEGER NOT NULL DEFAULT 0,
  "delivered"   INTEGER NOT NULL DEFAULT 0,
  "problem"     TEXT,
  "sent_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_renewal_notices_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_renewal_notices_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "platform_renewal_notices_tenant_id_period_end_key"
  ON "platform_renewal_notices" ("tenant_id", "period_end");
CREATE INDEX "platform_renewal_notices_sent_at_idx" ON "platform_renewal_notices" ("sent_at");

REVOKE ALL ON "platform_renewal_notice_settings" FROM storageos_app;
REVOKE ALL ON "platform_renewal_notices" FROM storageos_app;
