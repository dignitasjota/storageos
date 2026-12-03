import { describe, expect, it } from 'vitest';

import { isValidCreditorId } from './collection';

import { isSepaIban, isValidBic, isValidIban, SepaBicSchema, SepaIbanSchema } from './index';

describe('validación SEPA', () => {
  it('IBAN: dígito de control y longitud del país', () => {
    expect(isValidIban('ES91 2100 0418 4502 0005 1332')).toBe(true);
    // Mismo control, una cifra de menos: España son 24 caracteres.
    expect(isValidIban('ES910418450200051332')).toBe(false);
  });

  it('IBAN de un país fuera de la zona SEPA: válido, pero no para una remesa', () => {
    const turkish = 'TR330006100519786457841326';
    expect(isValidIban(turkish)).toBe(true);
    expect(isSepaIban(turkish)).toBe(false);
    expect(SepaIbanSchema.safeParse(turkish).success).toBe(false);
    expect(SepaIbanSchema.safeParse('ES9121000418450200051332').success).toBe(true);
  });

  it('BIC con el patrón del esquema ISO', () => {
    expect(isValidBic('BBVAESMM')).toBe(true);
    expect(isValidBic('CAIXESBBXXX')).toBe(true);
    // El 7.º carácter no puede ser 0 ni 1; el 8.º no puede ser la O.
    expect(isValidBic('BBVAES00')).toBe(false);
    expect(isValidBic('ABCDESMO')).toBe(false);
    expect(SepaBicSchema.safeParse('BBVAES00').success).toBe(false);
    expect(SepaBicSchema.safeParse('').success).toBe(true);
  });

  it('identificador del acreedor español: 16 caracteres', () => {
    expect(isValidCreditorId('ES23ZZZ47690558N')).toBe(true);
    expect(isValidCreditorId('ES97ZZZB12345678')).toBe(true);
    expect(isValidCreditorId('ES98ZZZ12345678')).toBe(false);
  });
});
