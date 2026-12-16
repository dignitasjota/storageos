/**
 * Tamaño real de un trastero dentro de su tipo. Un tipo («Pequeño») puede tener
 * trasteros de distintos m²; la web los separa por m² para que lo que ve el
 * visitante sea lo que se le asigna al reservar.
 */

/** m² con dos decimales (el ancho × fondo de la base lleva cuatro). */
export function roundAreaM2(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

/** Clave única de un tamaño de un local: tipo + m². Sirve de `key` y de valor de selector. */
export function unitSizeKey(type: { id: string; areaM2?: number | null | undefined }): string {
  const area = roundAreaM2(type.areaM2);
  return area == null ? type.id : `${type.id}@${area}`;
}

/** Inversa de `unitSizeKey`. */
export function parseUnitSizeKey(key: string): { unitTypeId: string; areaM2: number | null } {
  const at = key.indexOf('@');
  if (at < 0) return { unitTypeId: key, areaM2: null };
  return { unitTypeId: key.slice(0, at), areaM2: roundAreaM2(key.slice(at + 1)) };
}

/** ¿Este m² es el de ese trastero? (tolera los cuatro decimales de la base) */
export function sameAreaM2(a: unknown, b: unknown): boolean {
  const x = roundAreaM2(a);
  const y = roundAreaM2(b);
  return x != null && y != null && x === y;
}
