import { zonedWallTimeToIso } from './spain-time';

/**
 * Filtro «Desde / Hasta» del registro de acciones y de los eventos de
 * seguridad: días completos en hora de España. `toDate` es el inicio del día
 * siguiente al último elegido (no incluido). Con `new Date('2026-12-10')` el
 * «Hasta» se quedaba en la madrugada y dejaba fuera el día elegido.
 */
export function spainDayRange(from: string, to: string): { fromDate?: string; toDate?: string } {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  return {
    ...(day.test(from) ? { fromDate: zonedWallTimeToIso(from, '00:00') } : {}),
    ...(day.test(to) ? { toDate: zonedWallTimeToIso(nextDay(to), '00:00') } : {}),
  };
}

function nextDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
