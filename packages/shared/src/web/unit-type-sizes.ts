/**
 * Tamaños de trastero en las webs de los negocios: orden y texto de los m².
 * El precio y la disponibilidad salen de la landing; aquí solo se ordenan y se
 * escriben las medidas que ya trae cada tipo (`areaM2`: media de sus trasteros
 * disponibles, o null si no hay medidas).
 */

export interface SizedUnitType {
  areaM2: number | null;
}

/** Tamaños de menos a más por m²; los que no tienen medidas, al final, en su orden. */
export function sortUnitTypesBySize<T extends SizedUnitType>(types: readonly T[]): T[] {
  return [...types].sort((a, b) => {
    if (a.areaM2 == null && b.areaM2 == null) return 0;
    if (a.areaM2 == null) return 1;
    if (b.areaM2 == null) return -1;
    return a.areaM2 - b.areaM2;
  });
}

/**
 * «2,2 m²» (o «2.2 m²» en inglés): una cifra con como mucho un decimal y el
 * separador del idioma. Null si el tipo no tiene medidas (no se inventa).
 */
export function areaM2Label(area: number | null, locale: string): string | null {
  if (area == null || !Number.isFinite(area) || area <= 0) return null;
  const figure = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(area);
  return `${figure} m²`;
}
