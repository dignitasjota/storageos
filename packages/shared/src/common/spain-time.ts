/**
 * Horas en la hora de España (península). El panel admin programa anuncios,
 * novedades y banners en hora de España aunque quien lo usa esté en otra zona:
 * el selector enseña y elige la hora de España y el API recibe el instante
 * correcto también los días del cambio de hora.
 */

export const SPAIN_TIME_ZONE = 'Europe/Madrid';

function partsIn(timeZone: string, d: Date): Record<string, string> {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
}

/**
 * Día (YYYY-MM-DD) y hora (HH:MM) de reloj en una zona → instante ISO (UTC).
 * Una hora que no existe (la que se salta al adelantar el reloj en marzo) pasa a
 * la siguiente que sí existe (02:30 → 03:30); una que se repite (octubre) toma
 * la primera vez.
 */
export function zonedWallTimeToIso(
  date: string,
  time: string,
  timeZone: string = SPAIN_TIME_ZONE,
): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  const wanted = Date.UTC(y, m - 1, d, hh, mm);
  const offsetAt = (t: number) => {
    const p = partsIn(timeZone, new Date(t));
    const shown = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
    );
    return shown - t;
  };
  // El desfase de antes y el de después del instante buscado: en un día normal
  // coinciden; el día del cambio, el que lleva a la hora pedida es el bueno.
  const before = offsetAt(wanted - 12 * 3_600_000);
  const after = offsetAt(wanted + 12 * 3_600_000);
  const first = wanted - before;
  if (first + offsetAt(first) === wanted) return new Date(first).toISOString();
  const second = wanted - after;
  if (second + offsetAt(second) === wanted) return new Date(second).toISOString();
  // La hora no existe (adelanto de marzo): la misma hora de reloj ya con el
  // horario nuevo, que cae justo después del salto.
  return new Date(wanted - before).toISOString();
}

/** Instante ISO → día (YYYY-MM-DD) y hora (HH:MM) de reloj en una zona. */
export function isoToZonedParts(
  iso: string,
  timeZone: string = SPAIN_TIME_ZONE,
): { date: string; time: string } {
  const p = partsIn(timeZone, new Date(iso));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** «18/12/2026, 09:30» en hora de España (lo que enseña el panel admin al programar). */
export function formatSpainDateTime(iso: string | Date | null | undefined): string {
  if (!iso) return '—';
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return '—';
  const p = partsIn(SPAIN_TIME_ZONE, d);
  return `${p.day}/${p.month}/${p.year}, ${p.hour}:${p.minute}`;
}
