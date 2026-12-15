/**
 * Formatos que pide schema.org para los datos del negocio local: el teléfono
 * en formato internacional y el rango de precios sin coma decimal ni
 * símbolos ambiguos.
 */

/**
 * Teléfono para el JSON-LD. Un número español de 9 cifras (6, 7, 8 o 9 al
 * principio) o con 34 delante va como `+34…`; otro número internacional con
 * `+` se deja con sus cifras; lo que no se reconoce se devuelve tal cual.
 */
export function phoneForSchema(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  if (/^[6789]\d{8}$/.test(digits)) return `+34${digits}`;
  if (/^0034[6789]\d{8}$/.test(digits)) return `+${digits.slice(2)}`;
  if (/^34[6789]\d{8}$/.test(digits)) return `+${digits}`;
  if (value.startsWith('+') && digits.length >= 8) return `+${digits}`;
  return value;
}

/** `€36.30-€102.85` (o `€36.30` si solo hay un precio): punto decimal y sin espacios. */
export function priceRangeForSchema(min: number, max: number): string {
  const euro = (n: number) => `€${(Math.round(n * 100) / 100).toFixed(2)}`;
  return min === max ? euro(min) : `${euro(min)}-${euro(max)}`;
}
