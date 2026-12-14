import { SUPPORT_SCHEDULE, SUPPORT_SLA_HOURS, type OpeningHours } from '@storageos/shared';

import { addBusinessHours } from '../business-hours';

/** Fecha límite de la primera respuesta, contando solo el horario de soporte. */
export function supportDueAt(since: Date, priority: keyof typeof SUPPORT_SLA_HOURS): Date {
  return addBusinessHours(
    since,
    SUPPORT_SLA_HOURS[priority],
    SUPPORT_SCHEDULE as OpeningHours,
    'Europe/Madrid',
  );
}
