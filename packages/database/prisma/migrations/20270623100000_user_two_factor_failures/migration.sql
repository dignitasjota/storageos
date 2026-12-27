-- Contador propio de códigos de dos pasos fallidos del equipo (el mismo que el
-- de super_admins). Aditiva.
ALTER TABLE "users"
  ADD COLUMN "two_factor_failed_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "two_factor_failed_since" TIMESTAMPTZ(6);
