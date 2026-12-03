import { describe, expect, it } from 'vitest';

import { isValidRedsysSecretKey, UpdateRedsysSettingsSchema } from './schemas';

// Clave pública del comercio de pruebas de Redsys (32 caracteres, 24 bytes).
const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';

describe('isValidRedsysSecretKey', () => {
  it('acepta la clave de 24 bytes en Base64 (y en base64url)', () => {
    expect(isValidRedsysSecretKey(TEST_KEY)).toBe(true);
    expect(isValidRedsysSecretKey(` ${TEST_KEY} `)).toBe(true);
    expect(isValidRedsysSecretKey('sq7HjrUOBfKmC576ILgskD5srU870gJ_')).toBe(true);
  });

  it('rechaza claves con otra longitud o caracteres', () => {
    expect(isValidRedsysSecretKey('clave-copiada-mal-del-banco')).toBe(false);
    expect(isValidRedsysSecretKey(TEST_KEY.slice(0, 31))).toBe(false);
    expect(isValidRedsysSecretKey(`${TEST_KEY}AAAA`)).toBe(false);
    expect(isValidRedsysSecretKey('sq7HjrUOBfKmC576 ILgskD5srU870gJ7')).toBe(false);
    expect(isValidRedsysSecretKey('')).toBe(false);
  });
});

describe('UpdateRedsysSettingsSchema', () => {
  const base = { merchantCode: '999008881', terminal: '1', enabled: true };

  it('acepta los datos del comercio de pruebas', () => {
    expect(UpdateRedsysSettingsSchema.safeParse({ ...base, secretKey: TEST_KEY }).success).toBe(
      true,
    );
    // Sin clave: se conserva la guardada.
    expect(UpdateRedsysSettingsSchema.safeParse(base).success).toBe(true);
  });

  it('rechaza un comercio, un terminal o una clave imposibles', () => {
    const bad = (patch: Record<string, unknown>) =>
      UpdateRedsysSettingsSchema.safeParse({ ...base, ...patch }).success;
    expect(bad({ merchantCode: 'abc 123' })).toBe(false);
    expect(bad({ merchantCode: '99900888' })).toBe(false);
    expect(bad({ terminal: 'ab' })).toBe(false);
    expect(bad({ terminal: '1234' })).toBe(false);
    expect(bad({ secretKey: 'clave-copiada-mal-del-banco' })).toBe(false);
  });
});
