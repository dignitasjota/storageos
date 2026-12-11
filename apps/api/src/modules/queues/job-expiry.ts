import { isJobExpired } from '@storageos/shared';

import type { Job } from 'bullmq';

/**
 * ¿El trabajo ha caducado? Lo miran los procesadores de correo, mensajes,
 * automatizaciones, recordatorios y cobros automáticos antes de hacer nada:
 * reintentar un fallo de hace semanas no debe escribir ni cobrar a nadie.
 */
export function jobExpired(queue: string, job: Job): boolean {
  return isJobExpired(queue, {
    name: job.name,
    timestamp: job.timestamp,
    delay: job.opts?.delay ?? 0,
  });
}
