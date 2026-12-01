import { describe, expect, it } from 'vitest';

import {
  describeTwoFactorPolicy,
  legacyRequireTwoFactorForManagers,
  twoFactorPolicyActive,
  twoFactorRequiredFor,
} from './two-factor-policy';

const ROLE_A = '11111111-1111-4111-8111-111111111111';
const ROLE_B = '22222222-2222-4222-8222-222222222222';

describe('regla de la verificación en dos pasos', () => {
  it('sin regla no se exige a nadie', () => {
    const p = { scope: 'none' as const, roleIds: [] };
    for (const role of ['owner', 'manager', 'staff', 'readonly']) {
      expect(twoFactorRequiredFor(p, { role })).toBe(false);
    }
    expect(twoFactorPolicyActive(p)).toBe(false);
  });

  it('propietarios y gestores: solo a esos roles base', () => {
    const p = { scope: 'managers' as const, roleIds: [] };
    expect(twoFactorRequiredFor(p, { role: 'owner' })).toBe(true);
    expect(twoFactorRequiredFor(p, { role: 'manager', tenantRoleId: ROLE_A })).toBe(true);
    expect(twoFactorRequiredFor(p, { role: 'staff' })).toBe(false);
    expect(twoFactorRequiredFor(p, { role: 'readonly', tenantRoleId: ROLE_A })).toBe(false);
  });

  it('propietarios y gestores: también un rol a medida con base de gestor o propietario', () => {
    const managers = { scope: 'managers' as const, roleIds: [] };
    const none = { scope: 'none' as const, roleIds: [] };
    const encargado = { role: 'staff', tenantRoleId: ROLE_A, tenantRoleBaseRole: 'manager' };
    expect(twoFactorRequiredFor(managers, encargado)).toBe(true);
    expect(twoFactorRequiredFor(none, encargado)).toBe(false);
    expect(twoFactorRequiredFor(managers, { role: 'readonly', tenantRoleBaseRole: 'owner' })).toBe(
      true,
    );
    expect(
      twoFactorRequiredFor(managers, {
        role: 'staff',
        tenantRoleId: ROLE_B,
        tenantRoleBaseRole: 'staff',
      }),
    ).toBe(false);
  });

  it('todo el equipo: a cualquiera', () => {
    const p = { scope: 'all' as const, roleIds: [] };
    expect(twoFactorRequiredFor(p, { role: 'readonly' })).toBe(true);
    expect(twoFactorRequiredFor(p, { role: 'staff', tenantRoleId: ROLE_B })).toBe(true);
  });

  it('roles a medida elegidos se suman a la regla', () => {
    const p = { scope: 'none' as const, roleIds: [ROLE_A] };
    expect(twoFactorRequiredFor(p, { role: 'staff', tenantRoleId: ROLE_A })).toBe(true);
    expect(twoFactorRequiredFor(p, { role: 'staff', tenantRoleId: ROLE_B })).toBe(false);
    expect(twoFactorRequiredFor(p, { role: 'staff', tenantRoleId: null })).toBe(false);
    expect(twoFactorRequiredFor(p, { role: 'owner' })).toBe(false);
    expect(twoFactorPolicyActive(p)).toBe(true);
    const withManagers = { scope: 'managers' as const, roleIds: [ROLE_A] };
    expect(twoFactorRequiredFor(withManagers, { role: 'staff', tenantRoleId: ROLE_A })).toBe(true);
    expect(twoFactorRequiredFor(withManagers, { role: 'manager' })).toBe(true);
  });

  it('equivalencia con el antiguo interruptor', () => {
    expect(legacyRequireTwoFactorForManagers('none')).toBe(false);
    expect(legacyRequireTwoFactorForManagers('managers')).toBe(true);
    expect(legacyRequireTwoFactorForManagers('all')).toBe(true);
  });

  it('describe a quién se exige', () => {
    expect(describeTwoFactorPolicy({ scope: 'none', roleIds: [] })).toBe('nadie');
    expect(describeTwoFactorPolicy({ scope: 'all', roleIds: [ROLE_A] }, ['Caja'])).toBe(
      'todo el equipo',
    );
    expect(describeTwoFactorPolicy({ scope: 'managers', roleIds: [ROLE_A] }, ['Caja'])).toBe(
      'propietarios y gestores y quien tenga el rol «Caja»',
    );
    expect(describeTwoFactorPolicy({ scope: 'none', roleIds: [ROLE_A, ROLE_B] }, ['A', 'B'])).toBe(
      'quien tenga los roles «A», «B»',
    );
  });
});
