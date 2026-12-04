import { describe, expect, it } from 'vitest';

import {
  LegacyInvoicesImportCommitSchema,
  legacyPendingAmount,
  parseLegacyAmount,
  parseLegacyDate,
  parseLegacyStatus,
  resolveLegacyAmounts,
} from './index';

describe('parseLegacyAmount', () => {
  it('lee los formatos habituales', () => {
    expect(parseLegacyAmount('1.234,56')).toBe(1234.56);
    expect(parseLegacyAmount('1,234.56')).toBe(1234.56);
    expect(parseLegacyAmount('60,5')).toBe(60.5);
    expect(parseLegacyAmount('60.50')).toBe(60.5);
    expect(parseLegacyAmount('1.234')).toBe(1234);
    expect(parseLegacyAmount('12.345.678,9')).toBe(12345678.9);
    expect(parseLegacyAmount('€ 121')).toBe(121);
    expect(parseLegacyAmount('121,00 €')).toBe(121);
    expect(parseLegacyAmount('121 EUR')).toBe(121);
    // Una celda numérica de Excel llega con punto decimal y a veces con restos.
    expect(parseLegacyAmount('60.4999999')).toBe(60.5);
    expect(parseLegacyAmount('1234.5')).toBe(1234.5);
    expect(parseLegacyAmount('1,234,567')).toBe(1234567);
    expect(parseLegacyAmount('1.2.3')).toBeNull();
  });

  it('negativos con signo o entre paréntesis', () => {
    expect(parseLegacyAmount('-12,10')).toBe(-12.1);
    expect(parseLegacyAmount('(12,10)')).toBe(-12.1);
    expect(parseLegacyAmount('12,10-')).toBe(-12.1);
  });

  it('vacío o texto → null', () => {
    expect(parseLegacyAmount('')).toBeNull();
    expect(parseLegacyAmount(undefined)).toBeNull();
    expect(parseLegacyAmount('doce')).toBeNull();
  });
});

describe('parseLegacyDate', () => {
  it('admite ISO, día/mes/año y serie de Excel', () => {
    expect(parseLegacyDate('2024-03-15')).toBe('2024-03-15');
    expect(parseLegacyDate('2024-3-5')).toBe('2024-03-05');
    expect(parseLegacyDate('15/03/2024')).toBe('2024-03-15');
    expect(parseLegacyDate('5-3-24')).toBe('2024-03-05');
    expect(parseLegacyDate('15.03.2024')).toBe('2024-03-15');
    expect(parseLegacyDate('15/03/2024 10:22')).toBe('2024-03-15');
    expect(parseLegacyDate('2024-03-15T00:00:00.000Z')).toBe('2024-03-15');
    expect(parseLegacyDate('45366')).toBe('2024-03-15');
  });

  it('rechaza fechas que no existen', () => {
    expect(parseLegacyDate('31/02/2024')).toBeNull();
    expect(parseLegacyDate('2024-13-01')).toBeNull();
    expect(parseLegacyDate('mañana')).toBeNull();
    expect(parseLegacyDate('')).toBeNull();
  });
});

describe('parseLegacyStatus', () => {
  it('reconoce el estado en español e inglés', () => {
    expect(parseLegacyStatus('Pagada')).toBe('paid');
    expect(parseLegacyStatus('COBRADA')).toBe('paid');
    expect(parseLegacyStatus('Pendiente de pago')).toBe('pending');
    expect(parseLegacyStatus('impagada')).toBe('pending');
    expect(parseLegacyStatus('Anulada')).toBe('cancelled');
    expect(parseLegacyStatus('cancelled')).toBe('cancelled');
    // Como los exporta SpaceManager (en inglés).
    expect(parseLegacyStatus('Outstanding')).toBe('pending');
    expect(parseLegacyStatus('Part Paid')).toBe('pending');
    expect(parseLegacyStatus('Voided')).toBe('cancelled');
    expect(parseLegacyStatus('')).toBeNull();
    expect(parseLegacyStatus('quizá')).toBeNull();
  });
});

describe('resolveLegacyAmounts', () => {
  const base = { base: null, taxAmount: null, total: null, amountPaid: null, status: null };

  it('con total y base calcula el IVA', () => {
    const r = resolveLegacyAmounts({ ...base, base: 100, total: 121, status: 'paid' });
    expect(r).toEqual({
      ok: true,
      value: { base: 100, taxAmount: 21, total: 121, amountPaid: 121, status: 'paid' },
    });
  });

  it('con base e IVA calcula el total', () => {
    const r = resolveLegacyAmounts({ ...base, base: 50, taxAmount: 10.5, status: 'pending' });
    expect(r.ok && r.value).toEqual({
      base: 50,
      taxAmount: 10.5,
      total: 60.5,
      amountPaid: 0,
      status: 'pending',
    });
  });

  it('con solo el total va sin IVA', () => {
    const r = resolveLegacyAmounts({ ...base, total: 80, status: 'paid' });
    expect(r.ok && r.value).toMatchObject({ base: 80, taxAmount: 0, total: 80 });
  });

  it('el estado sale de lo cobrado si falta', () => {
    const paid = resolveLegacyAmounts({ ...base, total: 121, amountPaid: 121 });
    expect(paid.ok && paid.value.status).toBe('paid');
    const partial = resolveLegacyAmounts({ ...base, total: 121, amountPaid: 21 });
    expect(partial.ok && partial.value.status).toBe('pending');
  });

  it('avisa si no cuadra o falta lo necesario', () => {
    const r = resolveLegacyAmounts({
      ...base,
      base: 100,
      taxAmount: 21,
      total: 130,
      status: 'paid',
    });
    expect(r.ok).toBe(false);
    expect(resolveLegacyAmounts({ ...base, status: 'paid' }).ok).toBe(false);
    expect(resolveLegacyAmounts({ ...base, total: 10 }).ok).toBe(false);
    const over = resolveLegacyAmounts({ ...base, total: 10, amountPaid: 20, status: 'paid' });
    expect(over.ok).toBe(false);
  });

  it('admite abonos (total negativo)', () => {
    const r = resolveLegacyAmounts({ ...base, base: -50, total: -60.5, status: 'paid' });
    expect(r.ok && r.value).toMatchObject({ taxAmount: -10.5, amountPaid: -60.5 });
  });
});

describe('legacyPendingAmount', () => {
  it('solo cuenta lo pendiente', () => {
    expect(legacyPendingAmount({ status: 'pending', total: 121, amountPaid: 21 })).toBe(100);
    expect(legacyPendingAmount({ status: 'paid', total: 121, amountPaid: 121 })).toBe(0);
    expect(legacyPendingAmount({ status: 'cancelled', total: 121, amountPaid: 0 })).toBe(0);
  });
});

describe('LegacyInvoicesImportCommitSchema', () => {
  it('admite el sistema de origen y el nombre del fichero', () => {
    const r = LegacyInvoicesImportCommitSchema.parse({ csv: 'a', sourceSystem: ' SpaceManager ' });
    expect(r).toMatchObject({ sourceSystem: 'SpaceManager', format: 'csv', onDuplicate: 'skip' });
  });
});
