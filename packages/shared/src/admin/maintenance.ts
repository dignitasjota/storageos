/**
 * Mantenimientos programados: una ventana futura que se anuncia con antelación
 * (banner y página de estado), sigue anunciada mientras dura y desaparece sola
 * al terminar. Todo sale de las fechas: no hace falta ninguna tarea.
 */
import { z } from 'zod';

import { isoToZonedParts } from '../common/spain-time';

export const MAINTENANCE_PHASES = [
  'scheduled',
  'announced',
  'in_progress',
  'done',
  'cancelled',
] as const;
export type MaintenancePhase = (typeof MAINTENANCE_PHASES)[number];

export const MAINTENANCE_PHASE_LABELS: Record<MaintenancePhase, string> = {
  scheduled: 'Programado, aún sin anunciar',
  announced: 'Anunciado',
  in_progress: 'En marcha',
  done: 'Terminado',
  cancelled: 'Cancelado',
};

/** Con cuánta antelación se anuncia, si no se dice otra cosa. */
export const MAINTENANCE_DEFAULT_ANNOUNCE_HOURS = 48;
export const MAINTENANCE_MAX_ANNOUNCE_HOURS = 24 * 14;
/** Un mantenimiento más largo que esto es, casi seguro, una fecha mal puesta. */
export const MAINTENANCE_MAX_DURATION_HOURS = 24 * 3;

export const MaintenanceSchema = z
  .object({
    /** Qué se va a hacer y qué dejará de funcionar. Es público. */
    message: z
      .string()
      .trim()
      .min(5, 'Cuenta qué se va a hacer (al menos 5 caracteres)')
      .max(300, 'El mensaje no puede pasar de 300 caracteres'),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
    announceHours: z
      .number()
      .int()
      .min(0)
      .max(MAINTENANCE_MAX_ANNOUNCE_HOURS)
      .default(MAINTENANCE_DEFAULT_ANNOUNCE_HOURS),
  })
  .refine((v) => Date.parse(v.endsAt) > Date.parse(v.startsAt), {
    message: 'El final tiene que ser posterior al inicio',
    path: ['endsAt'],
  })
  .refine(
    (v) =>
      Date.parse(v.endsAt) - Date.parse(v.startsAt) <= MAINTENANCE_MAX_DURATION_HOURS * 3_600_000,
    { message: 'Un mantenimiento no puede durar más de 3 días', path: ['endsAt'] },
  );
export type MaintenanceInput = z.infer<typeof MaintenanceSchema>;

export interface MaintenanceDates {
  announceFrom: string | Date;
  startsAt: string | Date;
  endsAt: string | Date;
  cancelledAt?: string | Date | null;
}

export function maintenancePhase(m: MaintenanceDates, now = new Date()): MaintenancePhase {
  if (m.cancelledAt) return 'cancelled';
  const at = now.getTime();
  if (at >= new Date(m.endsAt).getTime()) return 'done';
  if (at >= new Date(m.startsAt).getTime()) return 'in_progress';
  return at >= new Date(m.announceFrom).getTime() ? 'announced' : 'scheduled';
}

/** Lo que ven los negocios y la página pública. */
export interface PublicMaintenanceDto {
  message: string;
  startsAt: string;
  endsAt: string;
}

export interface AdminMaintenanceDto extends PublicMaintenanceDto {
  id: string;
  announceFrom: string;
  announceHours: number;
  phase: MaintenancePhase;
  createdByName: string | null;
}

/** Día («14/12») y hora («02:00») en España. */
function spainParts(value: string | Date): { day: string; time: string } {
  const { date, time } = isoToZonedParts(new Date(value).toISOString());
  return { day: `${date.slice(8, 10)}/${date.slice(5, 7)}`, time };
}

/** «el 14/12 de 02:00 a 04:00» o, si cruza de día, «del 14/12 a las 23:00 al 15/12 a las 01:00». */
export function maintenanceWindowText(startsAt: string | Date, endsAt: string | Date): string {
  const from = spainParts(startsAt);
  const to = spainParts(endsAt);
  return from.day === to.day
    ? `el ${from.day} de ${from.time} a ${to.time}`
    : `del ${from.day} a las ${from.time} al ${to.day} a las ${to.time}`;
}

export const MAINTENANCE_BANNER_PHASES = ['before', 'during'] as const;

/**
 * Los dos banners de un mantenimiento: el que lo anuncia (hasta que empieza) y
 * el de mientras dura. Sin antelación, el primero no existe.
 */
export function maintenanceBanners(m: {
  message: string;
  announceFrom: Date;
  startsAt: Date;
  endsAt: Date;
}): {
  phase: (typeof MAINTENANCE_BANNER_PHASES)[number];
  message: string;
  level: 'info' | 'warning';
  startsAt: Date;
  endsAt: Date;
}[] {
  const window = maintenanceWindowText(m.startsAt, m.endsAt);
  const end = spainParts(m.endsAt);
  const until = `${end.time} del ${end.day}`;
  const during = {
    phase: 'during' as const,
    message: `Mantenimiento en marcha hasta las ${until} (hora de España): ${m.message}`,
    level: 'warning' as const,
    startsAt: m.startsAt,
    endsAt: m.endsAt,
  };
  if (m.announceFrom >= m.startsAt) return [during];
  return [
    {
      phase: 'before' as const,
      message: `Mantenimiento programado ${window} (hora de España): ${m.message}`,
      level: 'info' as const,
      startsAt: m.announceFrom,
      endsAt: m.startsAt,
    },
    during,
  ];
}
