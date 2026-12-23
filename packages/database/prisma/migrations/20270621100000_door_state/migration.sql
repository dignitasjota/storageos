ALTER TABLE "access_devices"
  ADD COLUMN "door_contact" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "door_state" TEXT,
  ADD COLUMN "door_state_at" TIMESTAMPTZ(6),
  ADD CONSTRAINT "access_devices_door_state_check"
    CHECK ("door_state" IN ('open', 'closed', 'forced'));
