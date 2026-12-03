-- Promesa de pago de un tenant (recordatorios de impago de la suscripción):
-- «no reclamar hasta el día X» con su motivo. Una vigente por tenant.
CREATE TABLE "platform_payment_promises" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "until" DATE NOT NULL,
  "reason" TEXT NOT NULL,
  "created_by_id" UUID,
  "created_by_name" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ended_at" TIMESTAMPTZ(6),
  "ended_reason" TEXT,
  "ended_by_id" UUID,
  CONSTRAINT "platform_payment_promises_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_payment_promises_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "platform_payment_promises_tenant_id_created_at_idx"
  ON "platform_payment_promises"("tenant_id", "created_at");

-- Una sola promesa vigente por tenant.
CREATE UNIQUE INDEX "platform_payment_promises_one_active"
  ON "platform_payment_promises"("tenant_id") WHERE "ended_at" IS NULL;

-- Solo la usa el panel del super admin (conexión de administración).
REVOKE ALL ON "platform_payment_promises" FROM storageos_app;
