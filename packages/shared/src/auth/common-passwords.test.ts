import { describe, expect, it } from 'vitest';

import { PortalResetPasswordSchema, PortalSetPasswordSchema } from '../billing/schemas';

import { isCommonPassword } from './common-passwords';

describe('contraseñas comunes', () => {
  it('reconoce las habituales sin mirar mayúsculas', () => {
    expect(isCommonPassword('Password123')).toBe(true);
    expect(isCommonPassword('contraseña')).toBe(true);
    expect(isCommonPassword('ClaveDeAna77')).toBe(false);
  });

  it('el área de clientes no deja ponerlas', () => {
    expect(PortalSetPasswordSchema.safeParse({ password: '12345678' }).success).toBe(false);
    expect(PortalSetPasswordSchema.safeParse({ password: 'ClaveDeAna77' }).success).toBe(true);
    const token = `${'a'.repeat(32)}.${'b'.repeat(32)}`;
    expect(PortalResetPasswordSchema.safeParse({ token, password: 'qwertyuiop' }).success).toBe(
      false,
    );
  });
});
