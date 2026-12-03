import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { AdminReceivablePromiseDto } from '@storageos/shared';

/**
 * Promesas de pago (o pausas del escalado) vigentes de cada tenant: «no
 * reclamar hasta el día X». Las crea «Recordatorios de impago»; Cobros
 * pendientes solo las enseña en la fila.
 *
 * Hueco preparado: mientras no exista el modelo de la promesa en esta rama,
 * no hay ninguna.
 */
export async function receivablePromises(
  _admin: PrismaAdminService,
  _tenantIds: string[],
  _now: Date,
): Promise<Map<string, AdminReceivablePromiseDto>> {
  return new Map();
}
