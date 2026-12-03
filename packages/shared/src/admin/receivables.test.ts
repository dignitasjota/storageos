import { describe, expect, it } from 'vitest';

import {
  allocateCents,
  installmentSelectionTotal,
  madridDayKey,
  receivableAgingBucket,
  RecordInstallmentPaymentSchema,
  renewalNoticeDue,
  UpdatePlatformRenewalNoticeSchema,
} from './receivables';

describe('allocateCents', () => {
  it('reparte en proporción y lo que sobra va a la partida mayor', () => {
    expect(allocateCents(10_000, [6_000, 4_000])).toEqual([6_000, 4_000]);
    // 100 € entre tres partes iguales: el céntimo que sobra va a la primera.
    expect(allocateCents(10_000, [1, 1, 1])).toEqual([3_334, 3_333, 3_333]);
    const out = allocateCents(9_000, [6_000, 4_000]);
    expect(out.reduce((a, b) => a + b, 0)).toBe(9_000);
    expect(out).toEqual([5_400, 3_600]);
  });

  it('con todo a cero, va a la primera; sin partidas, nada', () => {
    expect(allocateCents(500, [0, 0])).toEqual([500, 0]);
    expect(allocateCents(500, [])).toEqual([]);
  });

  it('cobrar de más también se reparte entero', () => {
    const out = allocateCents(12_101, [6_050, 6_050]);
    expect(out.reduce((a, b) => a + b, 0)).toBe(12_101);
  });
});

describe('installmentSelectionTotal', () => {
  it('suma las N primeras cuotas y los meses de cada extra, sin errores de coma', () => {
    expect(
      installmentSelectionTotal({
        planInstallments: [29.9, 29.9, 17.94],
        planCount: 2,
        addons: [{ monthly: 6.05, months: 3 }],
      }),
    ).toBe(77.95);
    expect(installmentSelectionTotal({ planInstallments: [10], planCount: 0, addons: [] })).toBe(0);
  });
});

describe('receivableAgingBucket', () => {
  it('tramos 0-30, 31-60, 61-90 y más de 90', () => {
    expect(receivableAgingBucket(0)).toBe('0_30');
    expect(receivableAgingBucket(30)).toBe('0_30');
    expect(receivableAgingBucket(31)).toBe('31_60');
    expect(receivableAgingBucket(60)).toBe('31_60');
    expect(receivableAgingBucket(61)).toBe('61_90');
    expect(receivableAgingBucket(90)).toBe('61_90');
    expect(receivableAgingBucket(91)).toBe('90_plus');
  });
});

describe('renewalNoticeDue', () => {
  it('avisa desde N días antes hasta el mismo día del vencimiento', () => {
    expect(renewalNoticeDue('2026-12-10', '2026-12-03', 7)).toBe(true);
    expect(renewalNoticeDue('2026-12-11', '2026-12-03', 7)).toBe(false);
    expect(renewalNoticeDue('2026-12-03', '2026-12-03', 7)).toBe(true);
    expect(renewalNoticeDue('2026-12-02', '2026-12-03', 7)).toBe(false);
  });

  it('cuenta días de calendario de Madrid (no las 24 h de UTC)', () => {
    // 23:30 UTC del 2 de diciembre ya es 3 de diciembre en Madrid.
    expect(madridDayKey(new Date('2026-12-02T23:30:00Z'))).toBe('2026-12-03');
    // En verano (UTC+2): 22:30 UTC ya es el día siguiente.
    expect(madridDayKey(new Date('2026-07-10T22:30:00Z'))).toBe('2026-07-11');
  });
});

describe('esquemas', () => {
  const base = {
    provider: 'bank_transfer' as const,
    amount: 30,
    expectedDue: new Date().toISOString(),
  };

  it('pago por cuotas: al menos una cuota o un extra, sin repetir extras, sin Stripe', () => {
    expect(RecordInstallmentPaymentSchema.safeParse({ ...base }).success).toBe(false);
    expect(RecordInstallmentPaymentSchema.safeParse({ ...base, planInstallments: 2 }).success).toBe(
      true,
    );
    const id = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    const addon = { tenantAddonId: id, months: 2, expectedDue: base.expectedDue };
    expect(RecordInstallmentPaymentSchema.safeParse({ ...base, addons: [addon] }).success).toBe(
      true,
    );
    expect(
      RecordInstallmentPaymentSchema.safeParse({ ...base, addons: [addon, addon] }).success,
    ).toBe(false);
    expect(
      RecordInstallmentPaymentSchema.safeParse({ ...base, provider: 'stripe', planInstallments: 1 })
        .success,
    ).toBe(false);
  });

  it('aviso de renovación: entre 1 y 30 días y algo que guardar', () => {
    expect(UpdatePlatformRenewalNoticeSchema.safeParse({}).success).toBe(false);
    expect(UpdatePlatformRenewalNoticeSchema.safeParse({ daysBefore: 0 }).success).toBe(false);
    expect(UpdatePlatformRenewalNoticeSchema.safeParse({ daysBefore: 31 }).success).toBe(false);
    expect(
      UpdatePlatformRenewalNoticeSchema.safeParse({ enabled: true, daysBefore: 7 }).success,
    ).toBe(true);
  });
});
