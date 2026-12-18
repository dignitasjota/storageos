-- Datos de facturación propios del inquilino: si están, sus facturas salen a
-- nombre de estos datos (p. ej. su empresa) y no de los de contacto.
ALTER TABLE customers
  ADD COLUMN bill_to_name TEXT,
  ADD COLUMN bill_to_tax_id TEXT,
  ADD COLUMN bill_to_address TEXT,
  ADD COLUMN bill_to_postal_code TEXT,
  ADD COLUMN bill_to_city TEXT,
  ADD COLUMN bill_to_country TEXT;

-- Nombre y NIF van juntos: o los dos o ninguno.
ALTER TABLE customers
  ADD CONSTRAINT customers_bill_to_complete
  CHECK ((bill_to_name IS NULL) = (bill_to_tax_id IS NULL));
