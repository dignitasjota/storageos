import { describe, expect, it } from 'vitest';

import {
  ADMIN_CRON_AREA_LABELS,
  ADMIN_CRON_INFO,
  adminCronLabel,
  describeCronSchedule,
} from './cron-catalog';
import { ADMIN_QUEUE_INFO, StartMaintenanceSchema } from './system-queues';

describe('catálogo de tareas programadas', () => {
  it('cada tarea tiene nombre, descripción y área, sin nombres repetidos', () => {
    const labels = Object.values(ADMIN_CRON_INFO).map((c) => c.label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const info of Object.values(ADMIN_CRON_INFO)) {
      expect(info.description.length).toBeGreaterThan(10);
      expect(ADMIN_CRON_AREA_LABELS[info.area]).toBeTruthy();
    }
    for (const queue of Object.values(ADMIN_QUEUE_INFO)) {
      expect(queue.description.length).toBeGreaterThan(10);
    }
  });

  it('una tarea desconocida enseña su nombre interno', () => {
    expect(adminCronLabel('no.existe')).toBe('no.existe');
    expect(adminCronLabel('dunning.daily')).toBe('Impagos de inquilinos');
  });

  it.each([
    ['* * * * *', null, 'Cada minuto'],
    ['*/10 * * * *', null, 'Cada 10 minutos'],
    ['25 * * * *', 'Europe/Madrid', 'Cada hora, en el minuto 25'],
    ['0 */6 * * *', null, 'Cada 6 horas'],
    ['0 2 * * *', null, 'Cada día a las 02:00 (UTC)'],
    ['30 0 * * *', 'Europe/Madrid', 'Cada día a las 00:30 (hora de España)'],
    ['15 8-12 * * *', 'Europe/Madrid', 'Cada día cada hora de 08:15 a 12:15 (hora de España)'],
    ['15 9 * * 1', 'Europe/Madrid', 'Los lunes a las 09:15 (hora de España)'],
    ['0 8 1 * *', null, 'El día 1 de cada mes a las 08:00 (UTC)'],
    ['30 4 * * 1-3', 'Europe/Madrid', 'De lunes a miércoles a las 04:30 (hora de España)'],
    ['0 9 4-10 * *', null, 'Del día 4 al 10 de cada mes a las 09:00 (UTC)'],
    ['0 9 1 1 *', null, '0 9 1 1 *'],
  ])('%s', (expression, zone, text) => {
    expect(describeCronSchedule(expression, zone)).toBe(text);
  });
});

describe('modo mantenimiento', () => {
  it('no admite más de 4 horas', () => {
    expect(StartMaintenanceSchema.safeParse({ minutes: 30 }).success).toBe(true);
    expect(StartMaintenanceSchema.safeParse({ minutes: 241 }).success).toBe(false);
    expect(StartMaintenanceSchema.safeParse({ minutes: 0 }).success).toBe(false);
  });
});
