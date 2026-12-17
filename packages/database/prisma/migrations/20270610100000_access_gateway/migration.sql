-- TrasterOS Gateway: el equipo de cada centro que habla con las controladoras.

-- Número corto con el que la controladora identifica cada código. Empieza alto para no
-- chocar con las personas que ya tenga dadas de alta.
CREATE SEQUENCE "access_credentials_hardware_number_seq" AS INTEGER START WITH 1000001;
ALTER TABLE "access_credentials"
  ADD COLUMN "hardware_number" INTEGER NOT NULL DEFAULT nextval('access_credentials_hardware_number_seq');
ALTER SEQUENCE "access_credentials_hardware_number_seq" OWNED BY "access_credentials"."hardware_number";
CREATE UNIQUE INDEX "access_credentials_hardware_number_key" ON "access_credentials" ("hardware_number");
GRANT USAGE, SELECT ON SEQUENCE "access_credentials_hardware_number_seq" TO storageos_app;

CREATE TABLE "gateways" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "facility_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "connection_mode" TEXT NOT NULL DEFAULT 'raspberry',
  -- Solo la clave pública: la privada no sale del equipo. Null = sin equipo.
  "public_key" TEXT,
  "enrolled_at" TIMESTAMPTZ(6),
  "enrol_code_hash" TEXT,
  "enrol_code_expires_at" TIMESTAMPTZ(6),
  "enrol_code_used_at" TIMESTAMPTZ(6),
  "version" TEXT,
  "health" JSONB NOT NULL DEFAULT '{}',
  "last_seen_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "gateways_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "gateways_connection_mode_check" CHECK ("connection_mode" IN ('raspberry', 'vpn', 'public_ip')),
  CONSTRAINT "gateways_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "gateways_facility_id_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
-- Un gateway, un centro.
CREATE UNIQUE INDEX "gateways_facility_id_key" ON "gateways" ("facility_id");
CREATE UNIQUE INDEX "gateways_enrol_code_hash_key" ON "gateways" ("enrol_code_hash");
CREATE INDEX "gateways_tenant_id_idx" ON "gateways" ("tenant_id");

CREATE TABLE "access_controllers" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "gateway_id" UUID NOT NULL,
  "vendor" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "password_encrypted" TEXT NOT NULL,
  "model" TEXT,
  "serial" TEXT,
  "firmware" TEXT,
  "door_count" INTEGER,
  "is_online" BOOLEAN NOT NULL DEFAULT false,
  "last_seen_at" TIMESTAMPTZ(6),
  "last_error" TEXT,
  -- Hasta dónde se ha leído su historial.
  "event_cursor" TEXT NOT NULL DEFAULT '',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "access_controllers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "access_controllers_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "access_controllers_gateway_id_fkey" FOREIGN KEY ("gateway_id") REFERENCES "gateways"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "access_controllers_tenant_id_idx" ON "access_controllers" ("tenant_id");
CREATE INDEX "access_controllers_gateway_id_idx" ON "access_controllers" ("gateway_id");

-- Una puerta de una controladora.
ALTER TABLE "access_devices"
  ADD COLUMN "controller_id" UUID,
  ADD COLUMN "controller_door" INTEGER,
  ADD CONSTRAINT "access_devices_controller_id_fkey" FOREIGN KEY ("controller_id") REFERENCES "access_controllers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "access_devices_controller_id_controller_door_key" ON "access_devices" ("controller_id", "controller_door");

CREATE TABLE "access_orders" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "controller_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  -- Códigos: cuál es, de quién y cómo tenía que quedar (nunca el PIN).
  "ref" TEXT,
  "credential_id" UUID,
  "fingerprint" TEXT,
  -- Puertas del código, o la que hay que abrir.
  "doors" INTEGER[] NOT NULL DEFAULT '{}',
  "error" TEXT,
  "expires_at" TIMESTAMPTZ(6),
  -- Cuándo salió hacia el gateway: desde ahí puede estar en la controladora.
  "sent_at" TIMESTAMPTZ(6),
  "delivered_at" TIMESTAMPTZ(6),
  "finished_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "access_orders_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "access_orders_kind_check" CHECK ("kind" IN ('put', 'remove', 'open')),
  CONSTRAINT "access_orders_status_check" CHECK ("status" IN ('pending', 'delivered', 'applied', 'failed', 'unconfirmed', 'expired', 'superseded')),
  CONSTRAINT "access_orders_ref_check" CHECK (("kind" = 'open') = ("ref" IS NULL)),
  CONSTRAINT "access_orders_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "access_orders_controller_id_fkey" FOREIGN KEY ("controller_id") REFERENCES "access_controllers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "access_orders_credential_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "access_credentials"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "access_orders_tenant_id_idx" ON "access_orders" ("tenant_id");
CREATE INDEX "access_orders_controller_id_ref_created_at_idx" ON "access_orders" ("controller_id", "ref", "created_at" DESC);
CREATE INDEX "access_orders_credential_id_idx" ON "access_orders" ("credential_id");
-- Solo una orden viva por código y controladora.
CREATE UNIQUE INDEX "access_orders_one_live_per_code" ON "access_orders" ("controller_id", "ref")
  WHERE "status" IN ('pending', 'delivered') AND "kind" <> 'open';

-- Referencia del registro en la controladora: el mismo acceso no se apunta dos veces.
ALTER TABLE "access_logs" ADD COLUMN "hardware_event_ref" TEXT;
CREATE UNIQUE INDEX "access_logs_hardware_event_ref_key" ON "access_logs" ("hardware_event_ref");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['gateways', 'access_controllers', 'access_orders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO storageos_app USING (tenant_id = current_setting(''app.current_tenant'', true)::uuid) WITH CHECK (tenant_id = current_setting(''app.current_tenant'', true)::uuid)', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON "gateways", "access_controllers", "access_orders" TO storageos_app;
