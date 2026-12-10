import { claimDailyCronRun, releaseDailyCronRun } from '../../common/cron-claim';

import type { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * Ejecuta `send` una vez al día entre todas las réplicas. El día solo queda
 * hecho si `send` devuelve `true` (entregado, o no había nada que mandar): si
 * devuelve `false` o falla, la reserva se suelta y la siguiente pasada de la
 * ventana lo vuelve a intentar.
 */
export async function runOnceADay(
  admin: PrismaAdminService,
  name: string,
  day: Date,
  send: () => Promise<boolean>,
): Promise<boolean> {
  if (!(await claimDailyCronRun(admin, name, day))) return false;
  let done = false;
  try {
    done = await send();
    return true;
  } finally {
    if (!done) await releaseDailyCronRun(admin, name, day);
  }
}
