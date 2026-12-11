import { zonedWallTimeToIso } from '../common/spain-time';

/**
 * Filtro «Desde / Hasta» de los eventos de seguridad por días de España: desde
 * las 00:00 del primero hasta el último instante del segundo. Con
 * `new Date('2026-12-10')` el «Hasta» se quedaba en la madrugada y dejaba fuera
 * el día elegido.
 */
export function securityDayRange(from: string, to: string): { fromDate?: string; toDate?: string } {
  return {
    ...(from ? { fromDate: zonedWallTimeToIso(from, '00:00') } : {}),
    ...(to
      ? {
          toDate: new Date(
            new Date(zonedWallTimeToIso(to, '23:59')).getTime() + 59_999,
          ).toISOString(),
        }
      : {}),
  };
}
