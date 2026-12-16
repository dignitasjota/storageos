-- Normas del local y propuesta de precio en un cambio de trastero.
ALTER TABLE "facilities" ADD COLUMN "house_rules" TEXT;
ALTER TABLE "unit_change_requests"
  ADD COLUMN "proposed_price" DECIMAL(10,2),
  ADD COLUMN "proposed_date" DATE,
  ADD COLUMN "proposed_at" TIMESTAMPTZ(6),
  ADD COLUMN "accepted_at" TIMESTAMPTZ(6);
