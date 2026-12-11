-- Avisos sobre la cuenta del super admin.

-- Desde qué IP y dispositivos ha entrado cada persona: lo que no esté, avisa.
CREATE TABLE "super_admin_known_devices" (
  "super_admin_id" UUID NOT NULL REFERENCES "super_admins"("id") ON DELETE CASCADE,
  "kind" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "super_admin_known_devices_pkey" PRIMARY KEY ("super_admin_id", "kind", "value"),
  CONSTRAINT "super_admin_known_devices_kind_check" CHECK ("kind" IN ('ip', 'device'))
);

REVOKE ALL ON "super_admin_known_devices" FROM storageos_app;

-- Aviso cuando otra persona del panel hace una acción delicada. Apagado hasta
-- que cada superadmin lo encienda.
ALTER TABLE "super_admins"
  ADD COLUMN "delicate_action_notices" BOOLEAN NOT NULL DEFAULT false;
