import { describe, expect, it } from 'vitest';

import { areaM2Label, sortUnitTypesBySize } from './unit-type-sizes';

describe('sortUnitTypesBySize', () => {
  it('ordena por m² de menos a más y deja al final los que no tienen medidas', () => {
    const sorted = sortUnitTypesBySize([
      { id: 'xl', areaM2: 14 },
      { id: 'sin', areaM2: null },
      { id: 's', areaM2: 2.1 },
      { id: 'm', areaM2: 3.2 },
    ]);
    expect(sorted.map((t) => t.id)).toEqual(['s', 'm', 'xl', 'sin']);
  });

  it('no cambia el array original', () => {
    const input = [{ areaM2: 5 }, { areaM2: 1 }];
    sortUnitTypesBySize(input);
    expect(input[0]?.areaM2).toBe(5);
  });

  it('conserva el orden de los que no tienen medidas', () => {
    const sorted = sortUnitTypesBySize([
      { id: 'a', areaM2: null },
      { id: 'b', areaM2: null },
    ]);
    expect(sorted.map((t) => t.id)).toEqual(['a', 'b']);
  });
});

describe('areaM2Label', () => {
  it('escribe los m² con coma en español y punto en inglés', () => {
    expect(areaM2Label(2.1, 'es-ES')).toBe('2,1 m²');
    expect(areaM2Label(2.1, 'en-GB')).toBe('2.1 m²');
  });

  it('no inventa medidas: sin dato o no válido, null', () => {
    expect(areaM2Label(null, 'es-ES')).toBeNull();
    expect(areaM2Label(0, 'es-ES')).toBeNull();
    expect(areaM2Label(-1, 'es-ES')).toBeNull();
    expect(areaM2Label(Number.NaN, 'es-ES')).toBeNull();
  });

  it('una cifra entera sin decimales', () => {
    expect(areaM2Label(6, 'es-ES')).toBe('6 m²');
  });
});
