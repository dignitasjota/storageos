import { Prisma } from '@storageos/database';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';
import type { SuperAdminNotificationDto } from '@storageos/shared';

/**
 * Notificaciones del super admin leídas **por persona** (tabla
 * `super_admin_notification_reads`). Lo usan la campana del equipo de
 * administración y la del comercial.
 *
 * - `team`: los avisos del equipo (sin destinatario) y los personales del que mira.
 * - `personal`: solo los suyos (comerciales).
 */
export type NotificationScope = 'team' | 'personal';

function scopeWhere(
  scope: NotificationScope,
  viewerId: string,
): Prisma.SuperAdminNotificationWhereInput {
  return scope === 'team'
    ? { OR: [{ recipientId: null }, { recipientId: viewerId }] }
    : { recipientId: viewerId };
}

function scopeSql(scope: NotificationScope, viewerId: string): Prisma.Sql {
  return scope === 'team'
    ? Prisma.sql`(n."recipient_id" IS NULL OR n."recipient_id" = ${viewerId}::uuid)`
    : Prisma.sql`n."recipient_id" = ${viewerId}::uuid`;
}

const unreadBy = (viewerId: string): Prisma.SuperAdminNotificationWhereInput => ({
  reads: { none: { superAdminId: viewerId } },
});

/**
 * Página de notificaciones de la más nueva a la más antigua. El cursor es la
 * última que se vio y se sigue por (fecha, id), no por posición: si una se lee
 * mientras tanto, «Sin leer» no se salta ninguna.
 */
export async function pageAdminNotifications(
  admin: PrismaAdminService,
  args: {
    scope: NotificationScope;
    viewerId: string;
    cursor?: string;
    limit?: number;
    unread?: boolean;
  },
): Promise<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(args.limit ?? 30, 1), 100);
  let after: Prisma.SuperAdminNotificationWhereInput | null = null;
  if (args.cursor) {
    const at = await admin.superAdminNotification.findUnique({
      where: { id: args.cursor },
      select: { id: true, createdAt: true },
    });
    if (at) {
      after = {
        OR: [{ createdAt: { lt: at.createdAt } }, { createdAt: at.createdAt, id: { lt: at.id } }],
      };
    }
  }
  const rows = await admin.superAdminNotification.findMany({
    where: {
      AND: [
        scopeWhere(args.scope, args.viewerId),
        ...(args.unread ? [unreadBy(args.viewerId)] : []),
        ...(after ? [after] : []),
      ],
    },
    include: { reads: { where: { superAdminId: args.viewerId }, select: { readAt: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
  });
  const items = rows.slice(0, limit).map(toDto);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

/** Las últimas `take` (para la campana). */
export async function listAdminNotifications(
  admin: PrismaAdminService,
  scope: NotificationScope,
  viewerId: string,
  take = 50,
): Promise<SuperAdminNotificationDto[]> {
  const rows = await admin.superAdminNotification.findMany({
    where: scopeWhere(scope, viewerId),
    include: { reads: { where: { superAdminId: viewerId }, select: { readAt: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
  });
  return rows.map(toDto);
}

export async function unreadAdminNotifications(
  admin: PrismaAdminService,
  scope: NotificationScope,
  viewerId: string,
): Promise<number> {
  return admin.superAdminNotification.count({
    where: { AND: [scopeWhere(scope, viewerId), unreadBy(viewerId)] },
  });
}

/** Marca una como leída para quien la mira (solo si puede verla). */
export async function markAdminNotificationRead(
  admin: PrismaAdminService,
  scope: NotificationScope,
  viewerId: string,
  id: string,
): Promise<void> {
  await admin.$executeRaw`
    INSERT INTO "super_admin_notification_reads" ("notification_id", "super_admin_id")
    SELECT n."id", ${viewerId}::uuid
      FROM "super_admin_notifications" n
     WHERE n."id" = ${id}::uuid AND ${scopeSql(scope, viewerId)}
    ON CONFLICT DO NOTHING`;
}

/** Todas las que ve como leídas, solo para él. */
export async function markAllAdminNotificationsRead(
  admin: PrismaAdminService,
  scope: NotificationScope,
  viewerId: string,
): Promise<void> {
  await admin.$executeRaw`
    INSERT INTO "super_admin_notification_reads" ("notification_id", "super_admin_id")
    SELECT n."id", ${viewerId}::uuid
      FROM "super_admin_notifications" n
     WHERE ${scopeSql(scope, viewerId)}
       AND NOT EXISTS (
         SELECT 1 FROM "super_admin_notification_reads" r
          WHERE r."notification_id" = n."id" AND r."super_admin_id" = ${viewerId}::uuid
       )
    ON CONFLICT DO NOTHING`;
}

function toDto(r: {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  createdAt: Date;
  reads: { readAt: Date }[];
}): SuperAdminNotificationDto {
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    body: r.body,
    link: r.link,
    readAt: r.reads[0]?.readAt.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  };
}
