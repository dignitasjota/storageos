-- Devolución de lo cobrado de más: no es una devolución de la factura (no
-- cambia su estado ni genera rectificativa). Aditiva.
SET lock_timeout = '5s';
ALTER TABLE "invoice_refunds" ADD COLUMN "excess" BOOLEAN NOT NULL DEFAULT false;
