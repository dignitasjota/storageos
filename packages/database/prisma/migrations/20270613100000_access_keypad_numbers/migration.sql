-- Número de usuario que se teclea antes del PIN en las puertas con gateway (número + PIN).
-- Uno por código y local: el principal es el número del trastero (1-999) y el resto va en
-- series de 4 cifras (5/6/7 adicionales, 8 visita, 9 pase nocturno, 4 lo demás).
CREATE TABLE "access_keypad_numbers" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "credential_id" UUID NOT NULL,
  "facility_id" UUID NOT NULL,
  "number" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "access_keypad_numbers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "access_keypad_numbers_number_check" CHECK ("number" > 0),
  CONSTRAINT "access_keypad_numbers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "access_keypad_numbers_credential_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "access_credentials"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "access_keypad_numbers_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- Un número por local, y un número por código en cada local.
CREATE UNIQUE INDEX "access_keypad_numbers_facility_number_key" ON "access_keypad_numbers" ("facility_id", "number");
CREATE UNIQUE INDEX "access_keypad_numbers_credential_facility_key" ON "access_keypad_numbers" ("credential_id", "facility_id");
CREATE INDEX "access_keypad_numbers_tenant_id_idx" ON "access_keypad_numbers" ("tenant_id");

ALTER TABLE "access_keypad_numbers" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "access_keypad_numbers" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "access_keypad_numbers" TO storageos_app;
