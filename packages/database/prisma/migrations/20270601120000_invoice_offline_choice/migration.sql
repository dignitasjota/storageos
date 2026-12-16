-- Forma de pago que el inquilino dijo que usaría para una factura concreta.
ALTER TABLE "invoices" ADD COLUMN "offline_payment_method" TEXT;
