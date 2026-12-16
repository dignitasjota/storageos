import { describe, expect, it } from 'vitest';

import { parseUnitSizeKey, roundAreaM2, sameAreaM2, unitSizeKey } from './unit-size';

describe('unit-size', () => {
  it('redondea a dos decimales y descarta lo que no es un área', () => {
    expect(roundAreaM2('3.7500')).toBe(3.75);
    expect(roundAreaM2(3.754)).toBe(3.75);
    expect(roundAreaM2(null)).toBeNull();
    expect(roundAreaM2(0)).toBeNull();
    expect(roundAreaM2('abc')).toBeNull();
  });

  it('la clave separa los tamaños de un mismo tipo', () => {
    const a = unitSizeKey({ id: 't1', areaM2: 3 });
    const b = unitSizeKey({ id: 't1', areaM2: 3.5 });
    expect(a).not.toBe(b);
    expect(unitSizeKey({ id: 't1', areaM2: 3.0001 })).toBe(a);
    expect(unitSizeKey({ id: 't1', areaM2: null })).toBe('t1');
  });

  it('parseUnitSizeKey invierte la clave', () => {
    expect(parseUnitSizeKey('t1@3.5')).toEqual({ unitTypeId: 't1', areaM2: 3.5 });
    expect(parseUnitSizeKey('t1')).toEqual({ unitTypeId: 't1', areaM2: null });
  });

  it('sameAreaM2 compara con dos decimales', () => {
    expect(sameAreaM2('3.5000', 3.5)).toBe(true);
    expect(sameAreaM2(3, 3.5)).toBe(false);
    expect(sameAreaM2(null, 3)).toBe(false);
  });
});
