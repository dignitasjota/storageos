-- Cambios de precio con fecha de entrada en vigor (mejoras de «Catálogo y
-- precios», 2026-12-04, área precios).
--
-- El precio de un plan va congelado en cada suscripción (y el de un extra en su
-- fila): al cambiar el catálogo, los tenants actuales siguen con el suyo. Para
-- subirlo (o bajarlo) también a los actuales, el super admin programa un cambio
-- con fecha (al menos 30 días después): se avisa a cada tenant al programarlo y
-- una tarea diaria lo aplica ese día (también en Stripe).
--
--  · `platform_price_changes`: cada cambio programado (plan o extra), con el
--    precio nuevo del catálogo, la fecha y su estado.
--  · `platform_price_change_targets`: a quién se aplica (la lista se fija al
--    programarlo), con su precio de antes, el aviso y el resultado.
-- Tablas globales: no las lee el rol de la aplicación.

CREATE TABLE "platform_price_changes" (
  "id"                      UUID NOT NULL DEFAULT uuid_generate_v7(),
  "kind"                    TEXT NOT NULL,
  "item_id"                 UUID NOT NULL,
  "item_name"               TEXT NOT NULL,
  "new_price_monthly"       DECIMAL(10, 2) NOT NULL,
  "new_price_yearly"        DECIMAL(10, 2),
  "stripe_price_id"         TEXT,
  "stripe_price_id_yearly"  TEXT,
  "effective_date"          DATE NOT NULL,
  "status"                  TEXT NOT NULL DEFAULT 'scheduled',
  "targets_count"           INTEGER NOT NULL DEFAULT 0,
  "note"                    TEXT,
  "notified_at"             TIMESTAMPTZ(6),
  "applied_at"              TIMESTAMPTZ(6),
  "cancelled_at"            TIMESTAMPTZ(6),
  "created_by_id"           UUID,
  "created_at"              TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at"              TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_price_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_price_changes_kind_check" CHECK ("kind" IN ('plan', 'addon')),
  CONSTRAINT "platform_price_changes_status_check"
    CHECK ("status" IN ('scheduled', 'applied', 'cancelled'))
);

-- Un solo cambio programado a la vez por plan o extra.
CREATE UNIQUE INDEX "platform_price_changes_one_scheduled"
  ON "platform_price_changes" ("kind", "item_id") WHERE "status" = 'scheduled';
CREATE INDEX "platform_price_changes_status_date_idx"
  ON "platform_price_changes" ("status", "effective_date");

CREATE TABLE "platform_price_change_targets" (
  "id"                 UUID NOT NULL DEFAULT uuid_generate_v7(),
  "price_change_id"    UUID NOT NULL,
  "tenant_id"          UUID NOT NULL,
  -- Fila del extra contratado (cambios de un extra); null en los de un plan.
  "tenant_addon_id"    UUID,
  "old_price_monthly"  DECIMAL(10, 2),
  "old_price_yearly"   DECIMAL(10, 2),
  "billing_cycle"      TEXT,
  "billing_mode"       TEXT,
  "via_stripe"         BOOLEAN NOT NULL DEFAULT false,
  -- pending · sending (enviándose) · sent · no_recipients · failed · not_needed (exenta)
  "notice_status"      TEXT NOT NULL DEFAULT 'pending',
  "notified_at"        TIMESTAMPTZ(6),
  -- pending · applying (aplicándose) · applied · skipped
  "status"             TEXT NOT NULL DEFAULT 'pending',
  "skip_reason"        TEXT,
  "applied_at"         TIMESTAMPTZ(6),
  -- null (no paga por Stripe) · updated · failed
  "stripe_status"      TEXT,
  "stripe_error"       TEXT,
  "created_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_price_change_targets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_price_change_targets_change_fkey" FOREIGN KEY ("price_change_id")
    REFERENCES "platform_price_changes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "platform_price_change_targets_tenant_id_fkey" FOREIGN KEY ("tenant_id")
    REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "platform_price_change_targets_change_tenant_key"
  ON "platform_price_change_targets" ("price_change_id", "tenant_id", "tenant_addon_id")
  NULLS NOT DISTINCT;
CREATE INDEX "platform_price_change_targets_tenant_idx"
  ON "platform_price_change_targets" ("tenant_id");

REVOKE ALL ON "platform_price_changes" FROM storageos_app;
REVOKE ALL ON "platform_price_change_targets" FROM storageos_app;
