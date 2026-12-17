-- Mejoras de accesos e incidencias del área de clientes.

-- Fecha en la que se espera resolver y aviso general para los inquilinos del local.
ALTER TABLE "incidents"
  ADD COLUMN "expected_date" DATE,
  ADD COLUMN "facility_notice" TEXT;

-- Conversación dentro de la incidencia.
ALTER TABLE "incident_comments"
  ADD COLUMN "visible_to_customer" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "from_customer" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "attachments" JSONB NOT NULL DEFAULT '[]';

-- El inquilino puede pedir un aviso cuando se use uno de los códigos que ha dado.
ALTER TABLE "customers"
  ADD COLUMN "notify_access_use" BOOLEAN NOT NULL DEFAULT false;
