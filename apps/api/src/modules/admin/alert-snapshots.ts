import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

/** La foto más reciente de un aviso periódico hecha antes de `before`. */
export async function previousSnapshot<T>(
  admin: PrismaAdminService,
  kind: string,
  before: Date,
): Promise<{ day: Date; data: T } | null> {
  const row = await admin.platformAlertSnapshot.findFirst({
    where: { kind, day: { lt: before } },
    orderBy: { day: 'desc' },
  });
  return row ? { day: row.day, data: row.data as T } : null;
}

export async function saveSnapshot(
  admin: PrismaAdminService,
  kind: string,
  day: Date,
  data: Prisma.InputJsonValue,
): Promise<void> {
  await admin.platformAlertSnapshot.upsert({
    where: { kind_day: { kind, day } },
    create: { kind, day, data },
    update: { data },
  });
}
