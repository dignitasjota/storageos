import { TwoFactorPolicyScopes } from '@storageos/shared';

import type { TwoFactorPolicy, TwoFactorPolicyScope } from '@storageos/shared';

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
