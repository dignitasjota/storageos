import { cronRunContext, markCronRunSkipped } from './cron-run-context';
import { isUniqueViolation } from './prisma-errors';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

function utcToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Tareas que van por estado y se pueden repetir el mismo día sin duplicar cobros
 * ni correos. Solo estas se retoman si el proceso cayó a mitad: antes de añadir
 * una, comprobarlo.
 */
export const RESUMABLE_CRONS = [
  'admin-tenants.scheduled',
  'catalog-price-changes.daily',
  'collections.alerts',
  'payment-plans.daily',
  'payments.auto-retry',
  'platform-dunning.daily',
  'platform-redsys.auto-charge',
  'platform-sepa.auto-prepare',
  'rent-increases.apply',
  'sepa.automation',
  'sepa.mandate-expiry',
  'verifactu.renuncia',
];

/** Más que lo que puede durar un repaso: antes podría seguir en marcha. */
export const CRON_STALE_MS = 75 * 60_000;

/**
 * Reclama la ejecución diaria de un cron insertando (name, día) en `cron_runs`.
 * Con varias réplicas del API, solo la primera gana (PK) y las demás se saltan
 * el trabajo — evita digests/dunning duplicados sin necesitar un lock de Redis.
 * Devuelve `true` si esta réplica debe ejecutar el cron.
 *
 * `day` es el día UTC salvo que se pase otro (los avisos con hora de España
 * usan el día de España: `todayInTimezone()`).
 */
export async function claimDailyCronRun(
  admin: PrismaAdminService,
  name: string,
  day: Date = utcToday(),
): Promise<boolean> {
  const store = cronRunContext.getStore();
  const claimed = () => {
    store?.claims?.push({ name, runOn: day });
    return true;
  };
  try {
    await admin.cronRun.create({ data: { name, runOn: day, job: store?.job ?? null } });
    return claimed();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Reservada y sin terminar desde hace rato: el proceso cayó. Solo una gana.
    const { count } = await admin.cronRun.updateMany({
      where: {
        name,
        runOn: day,
        finishedAt: null,
        job: { in: RESUMABLE_CRONS },
        createdAt: { lt: new Date(Date.now() - CRON_STALE_MS) },
      },
      data: { createdAt: new Date() },
    });
    if (count > 0) return claimed();
    markCronRunSkipped();
    return false;
  }
}

/** Suelta la reserva del día para poder reintentarlo (el envío no salió). */
export async function releaseDailyCronRun(
  admin: PrismaAdminService,
  name: string,
  day: Date = utcToday(),
): Promise<void> {
  await admin.cronRun.deleteMany({ where: { name, runOn: day } });
}

/**
 * Claves de reserva de las tareas mensuales y semanales: con ellas la tarea se
 * puede programar varios días seguidos (por si el proceso estaba parado) y solo
 * se hace una vez por periodo.
 */
export function firstOfMonth(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function mondayOfWeek(now = new Date()): Date {
  const sinceMonday = (now.getUTCDay() + 6) % 7;
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - sinceMonday),
  );
}
