-- Plazo para firmar y pagar un trastero adicional contratado desde el área de
-- clientes: lo elige cada negocio (24-168 h, 72 por defecto). La reserva online
-- de la web sigue con sus 72 h.
ALTER TABLE "tenants" ADD COLUMN "portal_unit_payment_hours" INTEGER NOT NULL DEFAULT 72;
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_portal_unit_payment_hours_check"
  CHECK ("portal_unit_payment_hours" BETWEEN 24 AND 168);

-- Horas del plazo con que se creó el contrato, para que el texto del contrato
-- diga el plazo de verdad. Null = el de la reserva online (72 h).
ALTER TABLE "contracts" ADD COLUMN "payment_hold_hours" INTEGER;
