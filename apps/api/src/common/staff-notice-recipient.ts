import { permissionsForRole, wantsNotice, type NoticeChannel } from '@storageos/shared';

/** Lo que hace falta saber de un usuario para decidir si le llega un aviso. */
export interface StaffNoticeUser {
  role?: string;
  tenantRole?: { permissions: string[] } | null;
  facilities?: { facilityId: string }[];
  notificationPrefs?: unknown;
}

/** Permisos efectivos, como en la sesión: el propietario nunca usa un rol a medida. */
export function staffPermissions(user: StaffNoticeUser): string[] {
  if (user.role !== 'owner' && user.tenantRole) return user.tenantRole.permissions;
  return user.role ? permissionsForRole(user.role as Parameters<typeof permissionsForRole>[0]) : [];
}

/** Campos de `User` que pide `shouldReceiveNotice`. */
export const STAFF_NOTICE_USER_SELECT = {
  role: true,
  tenantRole: { select: { permissions: true } },
  facilities: { select: { facilityId: true } },
  notificationPrefs: true,
} as const;

/**
 * ¿Le llega a este usuario, por este canal, un aviso del panel? Si es personal,
 * solo a su destinatario; si es de un local, a quien lo ve; y siempre según lo
 * que haya elegido en su perfil.
 */
export function shouldReceiveNotice(
  userId: string,
  user: StaffNoticeUser,
  notice: {
    type: string;
    userId?: string | null | undefined;
    facilityId?: string | null | undefined;
  },
  channel: NoticeChannel,
): boolean {
  if (notice.userId && notice.userId !== userId) return false;
  if (!notice.userId && notice.facilityId) {
    // El propietario ve todos los locales aunque le queden filas antiguas.
    const scope = user.role === 'owner' ? [] : (user.facilities ?? []);
    if (scope.length > 0 && !scope.some((f) => f.facilityId === notice.facilityId)) return false;
  }
  return wantsNotice(
    user.notificationPrefs,
    channel,
    notice.type,
    staffPermissions(user),
    user.role === 'owner',
  );
}

/**
 * Un negocio suspendido o de baja no recibe avisos fuera del panel, salvo las
 * respuestas de soporte (es como puede arreglarlo).
 */
export function noticeSilencedByTenant(
  tenant: { status: string; deletedAt: Date | null } | null,
  type: string,
): boolean {
  if (!tenant || tenant.deletedAt) return true;
  if (type === 'support.reply') return false;
  return tenant.status === 'suspended' || tenant.status === 'cancelled';
}
