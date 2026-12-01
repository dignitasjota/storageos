import { TwoFactorPolicyScopes } from '@storageos/shared';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';
import type {
  TwoFactorPolicy,
  TwoFactorPolicyScope,
  TwoFactorPolicySubject,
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
