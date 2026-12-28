-- Adeudo «cobrado sin aplicar» (el banco lo cobró y su factura no lo admitió)
-- ya resuelto por el equipo: devolvió el dinero o registró el cobro a mano.
-- Mientras sea null, su factura no entra en otra remesa.
ALTER TABLE "sepa_remittance_items" ADD COLUMN "unapplied_resolved_at" TIMESTAMPTZ(6);
