-- Devolución pedida a la pasarela de la que no se sabe si se hizo (sin respuesta).
-- Total devuelto que quedaría en el cobro si se hizo; aditiva, sin datos que mover.
ALTER TABLE "payments"
  ADD COLUMN "refund_unconfirmed_total" DECIMAL(12, 2),
  ADD COLUMN "refund_unconfirmed_at" TIMESTAMPTZ(6);

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_refund_unconfirmed_check" CHECK (
    (refund_unconfirmed_total IS NULL) = (refund_unconfirmed_at IS NULL)
    AND (refund_unconfirmed_total IS NULL
      OR (refund_unconfirmed_total > 0 AND refund_unconfirmed_total <= amount))
  );
