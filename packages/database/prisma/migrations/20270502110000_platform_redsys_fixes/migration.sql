-- TPV Redsys de la plataforma: arreglos de la revisión de 2026-12-09.

-- Cobro automático sin respuesta del banco: se avisa al super admin a las 48 h
-- (una vez) y lo resuelve a mano («Se cobró» / «No se cobró»).
ALTER TABLE "platform_redsys_orders"
  ADD COLUMN "unanswered_notified_at" TIMESTAMPTZ(6),
  ADD COLUMN "resolved_at" TIMESTAMPTZ(6),
  ADD COLUMN "resolved_by" UUID,
  -- Cobrada pero sin registrar: el motivo del último fallo (la tarea vuelve a
  -- intentar el registro, nunca el cargo).
  ADD COLUMN "register_error" TEXT,
  -- La orden cobra también los extras de la cuota (al guardar la tarjeta).
  ADD COLUMN "includes_addons" BOOLEAN NOT NULL DEFAULT false,
  -- Aviso al super admin de un aviso del TPV que no cuadra (una vez por orden).
  ADD COLUMN "review_notified_at" TIMESTAMPTZ(6);

CREATE INDEX "platform_redsys_orders_status_created_idx"
  ON "platform_redsys_orders" ("status", "created_at");
