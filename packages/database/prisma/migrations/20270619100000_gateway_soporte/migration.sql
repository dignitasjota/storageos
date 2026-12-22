-- Gateway: soporte sin túnel (reiniciar, pedir registros, probar la controladora, levantar un
-- bloqueo), reencontrar la controladora si cambia de IP y aceptar un certificado nuevo.

-- Las órdenes de soporte pueden ser de todo el gateway (sin controladora). Las nuevas llevan
-- siempre `gateway_id`; las de códigos, abrir y poner en hora siguen colgando de su controladora.
ALTER TABLE "access_orders" ALTER COLUMN "controller_id" DROP NOT NULL;
ALTER TABLE "access_orders"
  ADD COLUMN "gateway_id" UUID,
  ADD COLUMN "detail" TEXT;
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_gateway_id_fkey"
  FOREIGN KEY ("gateway_id") REFERENCES "gateways"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "access_orders_gateway_id_idx" ON "access_orders" ("gateway_id") WHERE "gateway_id" IS NOT NULL;

ALTER TABLE "access_orders" DROP CONSTRAINT "access_orders_kind_check";
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_kind_check"
  CHECK ("kind" IN ('put', 'remove', 'open', 'set_clock',
                    'support_restart', 'support_logs', 'support_probe', 'unlock_user', 'accept_cert'));

-- Sin referencia: abrir, poner en hora y las de soporte que no apuntan a nada.
ALTER TABLE "access_orders" DROP CONSTRAINT "access_orders_ref_check";
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_ref_check"
  CHECK (("kind" IN ('open', 'set_clock', 'support_restart', 'support_logs', 'support_probe'))
         = ("ref" IS NULL));

-- Solo las de todo el gateway (reiniciar, registros) no tienen controladora.
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_controller_check"
  CHECK (("kind" IN ('support_restart', 'support_logs')) = ("controller_id" IS NULL));
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_gateway_check"
  CHECK (("kind" IN ('support_restart', 'support_logs', 'support_probe', 'unlock_user', 'accept_cert'))
         = ("gateway_id" IS NOT NULL));

-- Solo una orden viva por código: las de soporte con referencia (usuario, huella) no cuentan.
DROP INDEX "access_orders_one_live_per_code";
CREATE UNIQUE INDEX "access_orders_one_live_per_code" ON "access_orders" ("controller_id", "ref")
  WHERE "status" IN ('pending', 'delivered') AND "kind" IN ('put', 'remove');

-- Dónde ha encontrado el gateway la controladora si su dirección ya no responde, y el
-- certificado nuevo que presenta (huella sha256 en hexadecimal).
ALTER TABLE "access_controllers"
  ADD COLUMN "found_address" TEXT,
  ADD COLUMN "cert_changed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "cert_fingerprint" TEXT;

-- Registros del agente pedidos por el super admin. Se guardan 7 días. Global: solo la usa la
-- conexión de administración (pueden llevar datos del equipo).
CREATE TABLE gateway_support_logs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v7(),
  gateway_id UUID NOT NULL REFERENCES gateways(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id UUID NOT NULL UNIQUE REFERENCES access_orders(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE INDEX gateway_support_logs_gateway_created ON gateway_support_logs (gateway_id, created_at DESC);
REVOKE ALL ON gateway_support_logs FROM storageos_app;
