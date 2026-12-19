-- Gateway: inventario de la controladora, reloj y órdenes de poner en hora.

-- Reloj de la controladora y cuándo se leyó su lista de fichas.
ALTER TABLE "access_controllers"
  ADD COLUMN "clock_offset_seconds" INTEGER,
  ADD COLUMN "clock_checked_at" TIMESTAMPTZ(6),
  ADD COLUMN "inventory_at" TIMESTAMPTZ(6);

-- Fichas que la controladora tiene y TrasterOS no conoce (sin PIN: solo la referencia).
CREATE TABLE "access_controller_unknown_refs" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "tenant_id" UUID NOT NULL,
  "controller_id" UUID NOT NULL,
  "ref" TEXT NOT NULL,
  "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "access_controller_unknown_refs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "access_controller_unknown_refs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "access_controller_unknown_refs_controller_id_fkey" FOREIGN KEY ("controller_id") REFERENCES "access_controllers"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "access_controller_unknown_refs_controller_id_ref_key" ON "access_controller_unknown_refs" ("controller_id", "ref");
CREATE INDEX "access_controller_unknown_refs_tenant_id_idx" ON "access_controller_unknown_refs" ("tenant_id");

ALTER TABLE "access_controller_unknown_refs" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "access_controller_unknown_refs" FOR ALL TO storageos_app
  USING (tenant_id = current_setting('app.current_tenant', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "access_controller_unknown_refs" TO storageos_app;

-- Las órdenes sin referencia son las de abrir y las de poner en hora.
ALTER TABLE "access_orders" DROP CONSTRAINT "access_orders_ref_check";
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_ref_check"
  CHECK (("kind" IN ('open', 'set_clock')) = ("ref" IS NULL));
