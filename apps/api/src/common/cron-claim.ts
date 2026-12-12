import { markCronRunSkipped } from './cron-run-context';
import { isUniqueViolation } from './prisma-errors';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

function utcToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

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
  try {
    await admin.cronRun.create({ data: { name, runOn: day } });
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) {
      markCronRunSkipped();
      return false;
    }
    throw err;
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
