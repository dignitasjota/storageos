-- Registro de acciones del super admin: copia del autor en cada entrada.
ALTER TABLE "super_admin_audit_logs"
  ADD COLUMN "actor_name" TEXT,
  ADD COLUMN "actor_email" TEXT;

UPDATE "super_admin_audit_logs" l
SET "actor_name" = a."full_name", "actor_email" = a."email"
FROM "super_admins" a
WHERE l."super_admin_id" = a."id";

-- Lo que alguna regla leía del registro pasa a donde corresponde: el registro
-- es solo un registro y una escritura perdida no puede cambiar el negocio.
ALTER TABLE "tenants"
  ADD COLUMN "cancel_scheduled_billing_mode" TEXT,
  ADD COLUMN "retention_playbook_at" TIMESTAMPTZ(6);

UPDATE "tenants" t
SET "cancel_scheduled_billing_mode" = (
  SELECT l."changes" ->> 'previousBillingMode'
  FROM "super_admin_audit_logs" l
  WHERE l."target_tenant_id" = t."id" AND l."action" = 'admin.tenant.cancel_scheduled'
  ORDER BY l."occurred_at" DESC
  LIMIT 1
)
WHERE t."cancel_scheduled_at" IS NOT NULL;

UPDATE "tenants" t
SET "retention_playbook_at" = l."last_at"
FROM (
  SELECT "target_tenant_id", MAX("occurred_at") AS "last_at"
  FROM "super_admin_audit_logs"
  WHERE "action" = 'admin.tenant.retention_playbook'
  GROUP BY "target_tenant_id"
) l
WHERE t."id" = l."target_tenant_id";

ALTER TABLE "super_admins"
  ADD COLUMN "two_factor_failed_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "two_factor_failed_since" TIMESTAMPTZ(6);

-- Tenants que ya se anonimizaron: fuera de su registro los textos personales.
UPDATE "super_admin_audit_logs"
SET "changes" = "changes" - 'email' - 'emails' - 'from' - 'to' - 'owners' - 'recipients' - 'reason' - 'note' - 'previousOwners' - 'newOwner'
WHERE jsonb_typeof("changes") = 'object'
  AND "action" <> 'admin.tenant.anonymized'
  AND "target_tenant_id" IN (
    SELECT "target_tenant_id" FROM "super_admin_audit_logs"
    WHERE "action" = 'admin.tenant.anonymized' AND "target_tenant_id" IS NOT NULL
  );
