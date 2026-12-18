/**
 * Número de usuario que se teclea antes del PIN en las puertas con gateway (`12#1234#`).
 *
 * Las controladoras Dahua solo apuntan quién entra si se teclea un número de usuario delante
 * del PIN (probado el 2026-12-18). Para que sea fácil de recordar:
 * - el código principal de un inquilino lleva el número de su trastero (1-999);
 * - lo demás va en series de 4 cifras, la cifra de la serie y el trastero con 3 cifras:
 *   5, 6 y 7 accesos adicionales, 8 visita, 9 pase nocturno (12 → 5012, 8012, 9012);
 * - lo que no va ligado a un trastero con número (cesiones de trasteros con letras, accesos
 *   temporales, personal…) o no cabe en su casilla, la serie 4 correlativa (4001, 4002…).
 * Un número de 1 a 3 cifras siempre es principal y uno de 4 cifras nunca lo es: no chocan.
 * Funciones puras.
 */

export type KeypadKind = 'main' | 'extra' | 'visit' | 'night' | 'other';

/** Hasta qué número de trastero se usa como número de usuario. */
export const MAX_UNIT_NUMBER = 999;
/** Serie 4: lo que no tiene casilla propia. Si se llenara, sigue en 40000. */
const POOL = { from: 4001, to: 4999 } as const;
const OVERFLOW = { from: 40_000, to: 49_999 } as const;

/** El número de un trastero, si su código es solo un número del 1 al 999 («12», «012»). */
export function unitNumber(code: string): number | null {
  const m = /^\s*0*(\d{1,3})\s*$/.exec(code);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= MAX_UNIT_NUMBER ? n : null;
}

/** Qué casilla le toca a un código según de dónde sale. */
export function keypadKind(source: string | null, hasCustomer: boolean): KeypadKind {
  switch (source) {
    case 'portal_self_service':
      return 'extra';
    case 'portal_visitor':
    case 'visitor':
      return 'visit';
    case 'night_pass':
      return 'night';
    case 'unit_cession':
      return 'main';
    case 'temporary':
      return 'other';
    default:
      // El que sale al firmar o pagar, o uno que el equipo crea a mano para un inquilino.
      return hasCustomer ? 'main' : 'other';
  }
}

/** Números que le corresponden, por orden de preferencia, antes de la serie 4. */
export function preferredNumbers(kind: KeypadKind, unit: number | null): number[] {
  if (unit === null) return [];
  switch (kind) {
    case 'main':
      return [unit];
    case 'extra':
      return [5000 + unit, 6000 + unit, 7000 + unit];
    case 'visit':
      return [8000 + unit];
    case 'night':
      return [9000 + unit];
    case 'other':
      return [];
  }
}

/**
 * El primer número libre para un código: su casilla si está libre y, si no, el primero libre
 * de la serie 4. Null solo si todo está ocupado (cincuenta mil números en un local).
 */
export function pickNumber(
  kind: KeypadKind,
  unit: number | null,
  taken: Set<number>,
): number | null {
  for (const n of preferredNumbers(kind, unit)) {
    if (!taken.has(n)) return n;
  }
  for (const range of [POOL, OVERFLOW]) {
    for (let n = range.from; n <= range.to; n++) {
      if (!taken.has(n)) return n;
    }
  }
  return null;
}

/** Lo que se teclea: número, almohadilla, PIN y almohadilla. */
export function keypadSequence(number: number, pin: string): string {
  return `${number}#${pin}#`;
}
