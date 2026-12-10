import { isUniqueViolation } from '../../common/prisma-errors';

import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { PlatformAlertSettings } from '@storageos/database';

/**
 * La fila única de ajustes de las alertas (la crea si no existe). La base de
 * datos solo admite una: si dos peticiones la crean a la vez, la segunda lee la
 * de la primera.
 */
export async function alertSettingsRow(admin: PrismaAdminService): Promise<PlatformAlertSettings> {
  const row = await admin.platformAlertSettings.findFirst();
  if (row) return row;
  try {
    return await admin.platformAlertSettings.create({ data: {} });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return admin.platformAlertSettings.findFirstOrThrow();
  }
}
