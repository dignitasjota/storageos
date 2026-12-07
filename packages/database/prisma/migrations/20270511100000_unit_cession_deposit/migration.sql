-- Fianza de los trasteros cedidos (solo informativa, diciembre de 2026).
--
-- El propietario deja constancia de la fianza que le da la persona a la que
-- presta el trastero: cuánto, cuándo la recibió y, al terminar, cuándo la
-- devolvió y cuánto (si devuelve menos). No genera cobros, facturas ni
-- movimientos de caja. Con importe y sin fecha de recepción = acordada pero
-- pendiente de recibir.
ALTER TABLE "unit_cessions"
  ADD COLUMN "deposit_amount" DECIMAL(10, 2),
  ADD COLUMN "deposit_received_on" DATE,
  ADD COLUMN "deposit_returned_on" DATE,
  ADD COLUMN "deposit_returned_amount" DECIMAL(10, 2),
  ADD COLUMN "deposit_notes" TEXT;

ALTER TABLE "unit_cessions"
  ADD CONSTRAINT "unit_cessions_deposit_check" CHECK (
    ("deposit_amount" IS NULL OR "deposit_amount" >= 0)
    AND ("deposit_returned_amount" IS NULL OR "deposit_returned_amount" >= 0)
    -- Sin recibirla no se devuelve.
    AND ("deposit_returned_on" IS NULL OR "deposit_received_on" IS NOT NULL)
    AND ("deposit_returned_amount" IS NULL OR "deposit_returned_amount" <= "deposit_amount")
  );
