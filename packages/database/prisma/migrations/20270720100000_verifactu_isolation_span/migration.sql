-- Veri*Factu: buscar por mitades el registro que hace que la AEAT devuelva un
-- envío entero. Aditiva: una búsqueda empezada antes (sin valor) sigue con todo
-- lo pendiente del emisor.

ALTER TABLE verifactu_emitters
  -- Entre cuántos registros (los primeros pendientes de la cadena) está.
  ADD COLUMN isolation_span INTEGER;
