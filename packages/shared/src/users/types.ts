import type { UserRole } from '../auth/enums';

/** Representacion completa de un user para la pantalla de gestion. */
export interface UserDetailDto {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: UserRole;
  /** Rol personalizado del tenant asignado (null = solo rol enum). */
  tenantRoleId: string | null;
  /**
   * Rol base del rol personalizado (`tenant_roles.base_role`); null sin rol
   * personalizado. Lo usa la regla de 2FA «propietarios y gestores».
   */
  tenantRoleBaseRole?: UserRole | null;
  /** Permisos por local: locales asignados ([] = ve todos los locales). */
  facilityIds: string[];
  isActive: boolean;
  emailVerifiedAt: string | null;
  twoFactorEnabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

/** Resumen para listados. */
export type UserSummaryDto = Pick<
  UserDetailDto,
  'id' | 'email' | 'fullName' | 'role' | 'isActive' | 'lastLoginAt' | 'twoFactorEnabled'
>;

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export interface InvitationDto {
  id: string;
  email: string;
  role: UserRole;
  invitedByName: string | null;
  status: InvitationStatus;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  /** `manual`, `expired` (se volvió a invitar) o `replaced_by_resend`. */
  revokedReason: string | null;
  /** Rol a medida que tendrá al aceptar (null = solo el rol base). */
  tenantRoleId: string | null;
  tenantRoleName: string | null;
  /** Locales a los que quedará restringido ([] = todos). */
  facilityIds: string[];
  createdAt: string;
}

/** GET /users/limits — plazas de usuario del plan (activos + invitaciones pendientes). */
export interface UserLimitsDto {
  /** Lo que cuenta para el límite: usuarios activos + invitaciones pendientes. */
  used: number;
  activeUsers: number;
  pendingInvitations: number;
  /** Tope del plan con sus extras; null = ilimitado. */
  limit: number | null;
}

/** GET /invitations/token/:token — informacion publica para mostrar la pantalla de aceptacion. */
export interface PublicInvitationDto {
  email: string;
  role: UserRole;
  tenant: { name: string; slug: string };
  inviterName: string | null;
  expiresAt: string;
}

/** GET /me/email-change — cambio de email pendiente de confirmar. */
export interface EmailChangeStatusDto {
  pendingEmail: string | null;
  expiresAt: string | null;
}
