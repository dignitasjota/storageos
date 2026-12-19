-- Orden de poner en hora la controladora (`set_clock`): un tipo más de orden.
ALTER TABLE "access_orders" DROP CONSTRAINT "access_orders_kind_check";
ALTER TABLE "access_orders" ADD CONSTRAINT "access_orders_kind_check"
  CHECK ("kind" IN ('put', 'remove', 'open', 'set_clock'));
