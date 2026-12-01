import { z } from 'zod';

/**
 * A quién exige el negocio la verificación en dos pasos.
 *
 * - `none`: a nadie (salvo los roles a medida elegidos en `roleIds`).
 * - `managers`: a propietarios y gestores (lo que antes era
 *   `requireTwoFactorForManagers = true`), por su rol base o por el rol base
 *   de su rol a medida.
 * - `all`: a todo el equipo.
 *
 * Con `none` o `managers` se pueden añadir roles a medida concretos
 * (`tenant_roles`): quien tenga uno de ellos también tendrá que activarla.
 */
export const TwoFactorPolicyScopes = ['none', 'managers', 'all'] as const;
export const TwoFactorPolicyScopeEnum = z.enum(TwoFactorPolicyScopes);
export type TwoFactorPolicyScope = (typeof TwoFactorPolicyScopes)[number];

export const TWO_FACTOR_POLICY_SCOPE_LABELS: Record<TwoFactorPolicyScope, string> = {
  none: 'A nadie',
  managers: 'A propietarios y gestores',
  all: 'A todo el equipo',
};

/** Máximo de roles a medida que se pueden elegir. */
export const TWO_FACTOR_POLICY_MAX_ROLES = 50;

export interface TwoFactorPolicy {
  scope: TwoFactorPolicyScope;
  /** Roles a medida a los que también se les exige. */
  roleIds: readonly string[];
}

/** Persona del equipo: su rol base y, si lo tiene, su rol a medida. */
export interface TwoFactorPolicySubject {
  role: string;
  tenantRoleId?: string | null;
  /** Rol base del rol a medida (`tenant_roles.base_role`), si tiene uno. */
  tenantRoleBaseRole?: string | null;
}

const MANAGER_ROLES: readonly string[] = ['owner', 'manager'];

/** ¿La regla del negocio exige la verificación en dos pasos a esta persona? */
export function twoFactorRequiredFor(
  policy: TwoFactorPolicy,
  subject: TwoFactorPolicySubject,
): boolean {
  if (policy.scope === 'all') return true;
  // «Propietarios y gestores» cuenta el rol base de la persona y el del rol a
  // medida que tenga (un rol «Encargado» con base gestor también entra).
  if (
    policy.scope === 'managers' &&
    (MANAGER_ROLES.includes(subject.role) ||
      (!!subject.tenantRoleBaseRole && MANAGER_ROLES.includes(subject.tenantRoleBaseRole)))
  ) {
    return true;
  }
  return !!subject.tenantRoleId && policy.roleIds.includes(subject.tenantRoleId);
}

/** ¿La regla exige la verificación a alguien? */
export function twoFactorPolicyActive(policy: TwoFactorPolicy): boolean {
  return policy.scope !== 'none' || policy.roleIds.length > 0;
}

/**
 * Valor equivalente del antiguo interruptor `requireTwoFactorForManagers`:
 * verdadero cuando la regla cubre a propietarios y gestores.
 */
export function legacyRequireTwoFactorForManagers(scope: TwoFactorPolicyScope): boolean {
  return scope !== 'none';
}

/** Texto corto de a quién se exige, para avisos y resúmenes. */
export function describeTwoFactorPolicy(
  policy: TwoFactorPolicy,
  roleNames: readonly string[] = [],
): string {
  const base =
    policy.scope === 'all'
      ? 'todo el equipo'
      : policy.scope === 'managers'
        ? 'propietarios y gestores'
        : null;
  if (policy.scope === 'all' || roleNames.length === 0) return base ?? 'nadie';
  const list = roleNames.map((n) => `«${n}»`).join(', ');
  const roles = `quien tenga ${roleNames.length === 1 ? 'el rol' : 'los roles'} ${list}`;
  return base ? `${base} y ${roles}` : roles;
}
