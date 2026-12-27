-- Caducidad y rotación de las claves de API. Aditiva: las claves que ya existen
-- quedan sin fecha de caducidad y siguen funcionando igual.
ALTER TABLE "api_keys"
  ADD COLUMN "expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "rotated_at" TIMESTAMPTZ(6),
  ADD COLUMN "expiry_notified_at" TIMESTAMPTZ(6);
