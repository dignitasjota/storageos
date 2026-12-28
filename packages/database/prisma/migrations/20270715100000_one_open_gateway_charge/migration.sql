-- Un solo cobro de pasarela EN CURSO por factura (antes contaban también los ya
-- cobrados, y la segunda cuota de un plan de pagos no se podía cobrar).
--
-- Cobrar de más lo impide ahora la comprobación de lo pendiente con la fila de
-- la factura bloqueada (`PaymentsService.chargeInvoice`). Además, un cobro que
-- se dio por no hecho y aparece confirmado cuando la factura ya tiene otro se
-- puede registrar: con el índice anterior se rechazaba.
--
-- Los datos no pueden incumplirlo: las filas que cubre son parte de las que ya
-- cubría el anterior. Todo el fichero va en una transacción: la tabla no se
-- queda sin índice en ningún momento.
--
-- Vuelta atrás: el índice anterior solo se puede recrear si ninguna factura
-- tiene ya dos cobros de pasarela confirmados.
DROP INDEX "payments_one_live_gateway_charge";

CREATE UNIQUE INDEX "payments_one_live_gateway_charge"
    ON "payments" ("invoice_id")
    WHERE "invoice_id" IS NOT NULL
      AND "gateway" IN ('stripe', 'gocardless')
      AND "status" IN ('pending', 'processing');
