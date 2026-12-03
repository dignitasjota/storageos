-- Los pagos de un extra cobrado aparte dicen «Extra: X» (antes «Add-on: X»).
-- El código reconoce los dos prefijos; esto solo deja el historial igual que lo
-- nuevo (estado de cuenta, calendario, «Hoy»). Las facturas ya emitidas no se
-- tocan: su concepto quedó fijado al emitirlas.
UPDATE tenant_subscription_payments
SET description = 'Extra: ' || ltrim(substr(description, length('Add-on:') + 1))
WHERE description LIKE 'Add-on:%';
