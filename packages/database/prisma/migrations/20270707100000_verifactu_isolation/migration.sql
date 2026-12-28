-- Veri*Factu: apartar el registro que hace que la AEAT devuelva un envío entero
-- (SoapFault). Tras ese fallo, los registros del emisor salen de uno en uno
-- hasta encontrarlo. Aditiva: sin valores, todo sigue como antes.

ALTER TABLE verifactu_emitters
  -- Desde cuándo salen de uno en uno (null = en lotes).
  ADD COLUMN isolating_since TIMESTAMPTZ(6),
  -- Último registro suelto que la AEAT sí procesó en esta búsqueda.
  ADD COLUMN isolation_ok_at TIMESTAMPTZ(6);

ALTER TABLE verifactu_records
  -- Última vez que salió solo y la AEAT devolvió el envío.
  ADD COLUMN alone_fault_at TIMESTAMPTZ(6);
