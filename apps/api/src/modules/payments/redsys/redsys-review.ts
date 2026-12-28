/** Lo que verá el equipo de un cobro que no coincide con lo pedido. */
export function mismatchReason(order: string, mismatch: string): string {
  return `El banco ha confirmado un cobro de la orden ${order} que no coincide con lo que se pidió (${mismatch}). No se ha aplicado a la factura: compruébalo en el panel de Redsys y registra el cobro a mano o devuélvelo.`;
}
