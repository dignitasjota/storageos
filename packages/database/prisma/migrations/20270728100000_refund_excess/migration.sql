-- Devolución de lo cobrado de más: no es una devolución de la factura (no
-- cambia su estado ni genera rectificativa). Aditiva.
ALTER TABLE "invoice_refunds" ADD COLUMN "excess" BOOLEAN NOT NULL DEFAULT false;
