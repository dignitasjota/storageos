-- Invitaciones de super admin: la cuenta no está activa hasta aceptarla.
-- `invited_at` no nulo = invitación sin aceptar (el enlace y su caducidad siguen
-- en password_reset_token_hash / password_reset_expires_at).
ALTER TABLE "super_admins" ADD COLUMN "invited_at" TIMESTAMPTZ(6);

-- Cuentas ya creadas por invitación que nadie ha llegado a usar: pasan a
-- pendientes. Solo si consta que se invitó (no se les dio contraseña a mano), no
-- han entrado nunca, no han puesto contraseña ni 2FA, y queda al menos otra
-- cuenta superadmin activa que sí ha entrado alguna vez.
UPDATE "super_admins" sa
SET "is_active" = false, "invited_at" = sa."created_at"
WHERE sa."is_active"
  AND sa."last_login_at" IS NULL
  AND NOT sa."two_factor_enabled"
  AND EXISTS (
    SELECT 1 FROM "super_admin_audit_logs" l
    WHERE l."target_id" = sa."id"
      AND (
        l."action" = 'admin.sales.rep_created'
        OR (l."action" = 'admin.super_admin.created' AND l."changes"->>'invited' = 'true')
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM "super_admin_audit_logs" l
    WHERE l."super_admin_id" = sa."id"
      AND l."action" IN (
        'admin.password.reset',
        'admin.password.changed',
        'admin.login.success',
        'admin.login.requires_2fa',
        'admin.2fa.challenge.success'
      )
  )
  AND NOT EXISTS (SELECT 1 FROM "super_admin_sessions" s WHERE s."super_admin_id" = sa."id")
  AND EXISTS (
    SELECT 1 FROM "super_admins" o
    WHERE o."id" <> sa."id"
      AND o."is_active"
      AND o."role" = 'superadmin'
      AND o."last_login_at" IS NOT NULL
  );
