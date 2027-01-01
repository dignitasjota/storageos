import { readAmount } from '../import-engine';

describe('importes al importar', () => {
  it.each([
    ['1.250', 1250],
    ['1.250,00', 1250],
    ['1,250.00', 1250],
    ['120 €', 120],
    ['60,5', 60.5],
  ])('«%s» es %d', (text, expected) => {
    const errors: string[] = [];
    expect(readAmount(text, 'fianza', errors)).toBe(expected);
    expect(errors).toEqual([]);
  });

  it('vacío es sin dato y un texto que no se entiende es un error, nunca un 0', () => {
    const errors: string[] = [];
    expect(readAmount('', 'fianza', errors)).toBeUndefined();
    expect(errors).toEqual([]);
    expect(readAmount('n/d', 'fianza', errors)).toBeUndefined();
    expect(errors).toEqual(['fianza: «n/d» no es un importe']);
  });
});
