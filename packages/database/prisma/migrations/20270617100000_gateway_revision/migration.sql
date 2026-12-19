-- Revisión del gateway de accesos.

-- Intentos seguidos sin éxito con la misma referencia: la espera entre reintentos se dobla.
ALTER TABLE access_orders ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;

-- Lo que mira el gateway cada vez que pregunta: la orden más nueva de cada referencia sin
-- contar las sustituidas, y la más nueva que llegó a salir. Índices parciales para no
-- recorrer todo el historial.
CREATE INDEX access_orders_live_ref_idx
  ON access_orders (controller_id, ref, created_at DESC, id DESC)
  WHERE kind <> 'open' AND status <> 'superseded';
CREATE INDEX access_orders_sent_ref_idx
  ON access_orders (controller_id, ref, created_at DESC, id DESC)
  WHERE kind <> 'open' AND sent_at IS NOT NULL;
