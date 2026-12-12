-- Cuenta propietaria protegida y cambio de email con confirmación.
ALTER TABLE "super_admins"
  ADD COLUMN "is_owner" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "pending_email" TEXT,
  ADD COLUMN "email_change_token_hash" TEXT,
  ADD COLUMN "email_change_expires_at" TIMESTAMPTZ(6);

-- Como mucho una cuenta propietaria.
CREATE UNIQUE INDEX "super_admins_one_owner" ON "super_admins" ("is_owner") WHERE "is_owner";

-- Con un solo superadmin activo no hay duda de quién es. Con varios no se
-- adivina: se elige en el panel o con el comando de rescate.
UPDATE "super_admins" SET "is_owner" = true
WHERE "role" = 'superadmin' AND "is_active"
  AND (SELECT count(*) FROM "super_admins" WHERE "role" = 'superadmin' AND "is_active") = 1;
