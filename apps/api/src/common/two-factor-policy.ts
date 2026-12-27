import { TwoFactorPolicyScopes, twoFactorRequiredFor } from '@storageos/shared';

import type { AuditService } from '../modules/auth/audit.service';
import type { TokensService } from '../modules/auth/tokens.service';
import type { PrismaAdminService } from '../modules/database/prisma-admin.service';
import type {
  LoginRequires2faEnrolmentResponse,
  TwoFactorPolicy,
  TwoFactorPolicyScope,
  TwoFactorPolicySubject,
  UserRole,
} from '@storageos/shared';

/** Columnas del tenant que guardan la regla de la verificación en dos pasos. */
export const TWO_FACTOR_POLICY_SELECT = {
  twoFactorScope: true,
  twoFactorRequiredRoleIds: true,
} as const;

/** Lee la regla del tenant tal y como se guarda en la base de datos. */
export function tenantTwoFactorPolicy(row: {
  twoFactorScope: string;
  twoFactorRequiredRoleIds: string[];
}): TwoFactorPolicy {
  const scope = (TwoFactorPolicyScopes as readonly string[]).includes(row.twoFactorScope)
    ? (row.twoFactorScope as TwoFactorPolicyScope)
    : 'none';
  return { scope, roleIds: row.twoFactorRequiredRoleIds };
}

/** Lo mínimo de una persona del equipo para aplicar la regla. */
interface TwoFactorUserRow {
  role: string;
  tenantRoleId: string | null;
}

/**
 * Persona del equipo tal y como la necesita `twoFactorRequiredFor`: su rol
 * base, su rol a medida y el rol base de este (`tenant_roles.base_role`), que
 * cuenta para «propietarios y gestores». Se lee con la conexión de
 * administración porque se usa también antes de tener sesión (login).
 */
export async function twoFactorSubjectOf(
  admin: Pick<PrismaAdminService, 'tenantRole'>,
  user: TwoFactorUserRow,
): Promise<TwoFactorPolicySubject> {
  if (!user.tenantRoleId) return { role: user.role, tenantRoleId: null, tenantRoleBaseRole: null };
  const tenantRole = await admin.tenantRole.findUnique({
    where: { id: user.tenantRoleId },
    select: { baseRole: true },
  });
  return {
    role: user.role,
    tenantRoleId: user.tenantRoleId,
    tenantRoleBaseRole: tenantRole?.baseRole ?? null,
  };
}

/**
 * Antes de abrir una sesión (contraseña, activación de la cuenta o
 * invitación aceptada): si la regla del negocio exige la verificación en dos
 * pasos a esta persona y no la tiene, devuelve la respuesta de alta forzosa
 * en lugar de la sesión. `null` = puede entrar.
 */
export async function twoFactorEnrolmentIfRequired(
  deps: {
    admin: Pick<PrismaAdminService, 'tenantRole'>;
    tokens: Pick<TokensService, 'sign2faEnrolmentRequired'>;
    audit: Pick<AuditService, 'write'>;
  },
  user: TwoFactorUserRow & { id: string; twoFactorEnabled: boolean },
  tenant: { id: string; twoFactorScope: string; twoFactorRequiredRoleIds: string[] },
  meta: { ipAddress?: string | undefined; userAgent?: string | undefined },
): Promise<LoginRequires2faEnrolmentResponse | null> {
  if (user.twoFactorEnabled) return null;
  const subject = await twoFactorSubjectOf(deps.admin, user);
  if (!twoFactorRequiredFor(tenantTwoFactorPolicy(tenant), subject)) return null;
  const role = user.role as UserRole;
  const { token: enrolmentToken, expiresIn } = await deps.tokens.sign2faEnrolmentRequired(
    user.id,
    tenant.id,
    role,
  );
  await deps.audit.write({
    tenantId: tenant.id,
    userId: user.id,
    action: 'auth.2fa.enrolment_required.issued',
    entityType: 'User',
    entityId: user.id,
    changes: { role },
    ipAddress: meta.ipAddress ?? null,
    userAgent: meta.userAgent ?? null,
  });
  return { requires2faEnrolment: true, enrolmentToken, expiresIn };
}
