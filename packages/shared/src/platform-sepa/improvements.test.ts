import { describe, expect, it } from 'vitest';

import {
  isAutoPrepareDay,
  mandateExpiryNotice,
  nextAutoPrepareDate,
  normalizeAutoPrepareDays,
  platformSepaDebitBreakdown,
  sepaDaysBetween,
  sepaUploadDeadline,
} from './improvements';

describe('remesa automática por lotes', () => {
  it('sin días elegidos se prepara cada día', () => {
    expect(isAutoPrepareDay('2027-03-09', [])).toBe(true);
    expect(nextAutoPrepareDate('2027-03-09', [])).toBeNull();
  });

  it('con días fijos solo esos días, y el siguiente salta de mes', () => {
    expect(isAutoPrepareDay('2027-03-01', [1, 15])).toBe(true);
    expect(isAutoPrepareDay('2027-03-02', [1, 15])).toBe(false);
    expect(nextAutoPrepareDate('2027-03-02', [15, 1])).toBe('2027-03-15');
    expect(nextAutoPrepareDate('2027-03-20', [1, 15])).toBe('2027-04-01');
  });

  it('limpia los días: sin repetir, ordenados y de 1 a 28', () => {
    expect(normalizeAutoPrepareDays([15, 1, 15, 0, 29, 2.5])).toEqual([1, 15]);
  });
});

describe('fecha límite para subir el fichero', () => {
  it('el día hábil anterior al cargo', () => {
    // Jueves 11 → miércoles 10.
    expect(sepaUploadDeadline('2027-03-11')).toBe('2027-03-10');
    // Lunes 15 → viernes 12.
    expect(sepaUploadDeadline('2027-03-15')).toBe('2027-03-12');
    // Martes 30 de marzo de 2027 (Lunes de Pascua el 29) → viernes 26 (Viernes Santo) no: jueves 25.
    expect(sepaUploadDeadline('2027-03-30')).toBe('2027-03-25');
  });

  it('cuenta los días entre dos fechas', () => {
    expect(sepaDaysBetween('2027-03-01', '2027-03-11')).toBe(10);
    expect(sepaDaysBetween('2027-03-11', '2027-03-01')).toBe(-10);
  });
});

describe('aviso de caducidad del mandato', () => {
  it('avisa con 60 días o menos y aún vigente', () => {
    // Firmado el 2024-05-01 sin cobros: caduca el 2027-05-01.
    expect(mandateExpiryNotice(null, '2024-05-01', '2027-03-02')).toEqual({
      expiresOn: '2027-05-01',
      daysLeft: 60,
      due: true,
    });
    expect(mandateExpiryNotice(null, '2024-05-01', '2027-03-01').due).toBe(false);
    expect(mandateExpiryNotice(null, '2024-05-01', '2027-05-02').due).toBe(false);
  });

  it('cuenta desde el último adeudo', () => {
    expect(mandateExpiryNotice('2026-01-15', '2020-01-01', '2027-03-01').due).toBe(false);
  });
});

describe('desglose del adeudo', () => {
  it('multiplica las cuotas, resta el cupón y saca el IVA incluido', () => {
    const b = platformSepaDebitBreakdown({
      periodLines: [
        { label: 'Plan Pro', amount: 149 },
        { label: 'Seguros', amount: 6 },
      ],
      periods: 2,
      gross: 310,
      discount: 31,
      couponCode: 'BIENVENIDA',
      vatRate: 21,
    });
    expect(b.lines).toEqual([
      { label: 'Plan Pro × 2 cuotas', amount: 298 },
      { label: 'Seguros × 2 cuotas', amount: 12 },
    ]);
    expect(b.total).toBe(279);
    expect(b.couponCode).toBe('BIENVENIDA');
    expect(b.vatAmount).toBeCloseTo(48.42, 2);
  });

  it('si un extra ya está pagado, la diferencia va en su línea y suma el total', () => {
    const b = platformSepaDebitBreakdown({
      periodLines: [
        { label: 'Plan Pro', amount: 149 },
        { label: 'Seguros', amount: 6 },
      ],
      periods: 1,
      gross: 149,
      discount: 0,
      couponCode: 'X',
      vatRate: 21,
    });
    expect(b.lines.at(-1)).toEqual({ label: 'Extras ya pagados por adelantado', amount: -6 });
    expect(b.lines.reduce((s, l) => s + l.amount, 0)).toBe(149);
    expect(b.couponCode).toBeNull();
  });
});
