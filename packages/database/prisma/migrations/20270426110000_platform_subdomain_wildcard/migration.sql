-- Subdominios comodín de la plataforma (`*.trasteros.pro`, docs/DEPLOYMENT.md §239).
-- Un único registro. Activo = todo subdominio de un negocio existente cuenta como
-- listo (un solo certificado comodín y un Proxy Host comodín en el proxy); apagado
-- = cada subdominio se marca «Hecho» a mano en el panel admin (`tenants.subdomain_ready_at`).
CREATE TABLE "platform_subdomain_settings" (
  "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
  "wildcard_enabled" BOOLEAN NOT NULL DEFAULT false,
  "wildcard_enabled_at" TIMESTAMPTZ(6),
  "updated_by_id" UUID,
  "last_check_host" TEXT,
  "last_check_ok" BOOLEAN,
  "last_check_status" INTEGER,
  "last_check_detail" TEXT,
  "last_check_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "platform_subdomain_settings_pkey" PRIMARY KEY ("id")
);
INSERT INTO "platform_subdomain_settings" ("wildcard_enabled") VALUES (false);

-- Tabla global: solo la conexión de administración.
REVOKE ALL ON "platform_subdomain_settings" FROM storageos_app;
