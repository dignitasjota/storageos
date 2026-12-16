-- Descuento que tenía el contrato antes de aceptar una oferta para quedarse:
-- vuelve cuando la oferta caduca.
ALTER TABLE "contracts" ADD COLUMN "discount_before_retention" JSONB;
-- Seguro que el inquilino ha pedido quitar: cubre hasta ese día, incluido.
ALTER TABLE "contracts" ADD COLUMN "insurance_ends_on" DATE;
