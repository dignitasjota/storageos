import { describe, expect, it } from 'vitest';

import { phoneForSchema, priceRangeForSchema } from './schema-format';

describe('phoneForSchema', () => {
  it('pone el prefijo de España a un móvil o fijo de 9 cifras', () => {
    expect(phoneForSchema('656398610')).toBe('+34656398610');
    expect(phoneForSchema('656 39 86 10')).toBe('+34656398610');
    expect(phoneForSchema('961234567')).toBe('+34961234567');
  });
  it('respeta el prefijo que ya lleva', () => {
    expect(phoneForSchema('+34 656 398 610')).toBe('+34656398610');
    expect(phoneForSchema('0034656398610')).toBe('+34656398610');
    expect(phoneForSchema('34656398610')).toBe('+34656398610');
    expect(phoneForSchema('+44 20 7946 0958')).toBe('+442079460958');
  });
  it('deja tal cual lo que no reconoce y devuelve null si está vacío', () => {
    expect(phoneForSchema('12345')).toBe('12345');
    expect(phoneForSchema('  ')).toBeNull();
    expect(phoneForSchema(null)).toBeNull();
  });
});

describe('priceRangeForSchema', () => {
  it('usa punto decimal y dos decimales', () => {
    expect(priceRangeForSchema(36.3, 102.85)).toBe('€36.30-€102.85');
    expect(priceRangeForSchema(50, 50)).toBe('€50.00');
  });
});
