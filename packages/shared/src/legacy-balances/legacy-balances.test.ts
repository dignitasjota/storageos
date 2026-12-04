import { describe, expect, it } from 'vitest';

import { parseLegacyAmount } from '../legacy-invoices/parse';

import { legacyBalanceLabel, legacyBalanceNumber } from './index';

describe('parseLegacyAmount', () => {
  it('lee los formatos habituales', () => {
    expect(parseLegacyAmount('121,00')).toBe(121);
    expect(parseLegacyAmount('1.234,56')).toBe(1234.56);
    expect(parseLegacyAmount('1,234.56')).toBe(1234.56);
    expect(parseLegacyAmount('1.234')).toBe(1234);
    expect(parseLegacyAmount('12.50')).toBe(12.5);
    expect(parseLegacyAmount('60,5 €')).toBe(60.5);
    expect(parseLegacyAmount('EUR 30')).toBe(30);
  });

  it('entiende los negativos (saldo a favor)', () => {
    expect(parseLegacyAmount('-50')).toBe(-50);
    expect(parseLegacyAmount('(50,00)')).toBe(-50);
    expect(parseLegacyAmount('50-')).toBe(-50);
  });

  it('devuelve null si no es un número', () => {
    expect(parseLegacyAmount('')).toBeNull();
    expect(parseLegacyAmount(undefined)).toBeNull();
    expect(parseLegacyAmount('abc')).toBeNull();
    expect(parseLegacyAmount('12,3,4')).toBeNull();
  });
});

describe('legacyBalanceNumber', () => {
  it('usa el número original y desempata si ya existe', () => {
    expect(legacyBalanceNumber('F-2024-001', new Set())).toBe('SA-F-2024-001');
    expect(legacyBalanceNumber('F-2024-001', new Set(['SA-F-2024-001']))).toBe('SA-F-2024-001-2');
  });

  it('sin número numera SA-1, SA-2…', () => {
    expect(legacyBalanceNumber(null, new Set())).toBe('SA-1');
    expect(legacyBalanceNumber('  ', new Set(['SA-1']))).toBe('SA-2');
  });
});

describe('legacyBalanceLabel', () => {
  it('nombra la factura original', () => {
    expect(legacyBalanceLabel({ number: 'F-1', issueDate: null, source: 'SpaceManager' })).toBe(
      'Factura F-1 (SpaceManager)',
    );
    expect(legacyBalanceLabel({ number: null, issueDate: null, source: null })).toBe(
      'Saldo pendiente (sistema anterior)',
    );
  });
});
