import { describe, expect, it } from 'vitest';

import { addDaysYmd } from '../contracts/pre-opening';

import {
  PRICE_CHANGE_MIN_DAYS,
  SchedulePriceChangeSchema,
  earliestPriceChangeDate,
  isPlanDowngrade,
  listPriceMonthlyNet,
  planFeatureDiff,
  priceChangeDateProblem,
} from './price-changes';

describe('cambios de precio con fecha', () => {
  it('el preaviso mínimo es de 30 días en el calendario', () => {
    expect(PRICE_CHANGE_MIN_DAYS).toBe(30);
    expect(earliestPriceChangeDate('2026-12-04')).toBe('2027-01-03');
    // Cruza febrero de un año bisiesto y cambia de año.
    expect(addDaysYmd('2028-02-15', 30)).toBe('2028-03-16');
    expect(addDaysYmd('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('rechaza fechas que no existen o antes del preaviso', () => {
    expect(priceChangeDateProblem('2027-01-03', '2026-12-04')).toBeNull();
    expect(priceChangeDateProblem('2027-06-01', '2026-12-04')).toBeNull();
    expect(priceChangeDateProblem('2027-01-02', '2026-12-04')).toMatch(/30 días/);
    expect(priceChangeDateProblem('2027-02-30', '2026-12-04')).toMatch(/no es válida/);
    expect(priceChangeDateProblem('3-1-2027', '2026-12-04')).toMatch(/no es válida/);
  });

  it('lo que aporta al mes sin IVA (como el MRR)', () => {
    const pricing = { includeVat: true, taxRate: 21 };
    expect(listPriceMonthlyNet({ monthly: 121, cycle: 'monthly', ...pricing })).toBe(100);
    // Anual: entre 12.
    expect(listPriceMonthlyNet({ monthly: 121, yearly: 1452, cycle: 'yearly', ...pricing })).toBe(
      100,
    );
    // Anual sin precio anual: el mensual.
    expect(listPriceMonthlyNet({ monthly: 121, yearly: 0, cycle: 'yearly', ...pricing })).toBe(100);
    // «+IVA»: el precio ya es la base; con cantidad.
    expect(
      listPriceMonthlyNet({
        monthly: 12,
        cycle: 'monthly',
        quantity: 3,
        includeVat: false,
        taxRate: 21,
      }),
    ).toBe(36);
  });

  it('el esquema pone la lista de excluidas vacía por defecto', () => {
    const parsed = SchedulePriceChangeSchema.parse({
      kind: 'plan',
      itemId: '018f0000-0000-7000-8000-000000000001',
      effectiveDate: '2027-02-01',
    });
    expect(parsed.excludedTenantIds).toEqual([]);
    expect(
      SchedulePriceChangeSchema.safeParse({
        kind: 'otro',
        itemId: '018f0000-0000-7000-8000-000000000001',
        effectiveDate: '2027-02-01',
      }).success,
    ).toBe(false);
  });
});

describe('impacto de editar un plan', () => {
  it('funciones quitadas y añadidas', () => {
    expect(planFeatureDiff(['sepa', 'insurance'], ['insurance', 'ai_assistant'])).toEqual({
      removed: ['sepa'],
      added: ['ai_assistant'],
    });
    expect(planFeatureDiff([], [])).toEqual({ removed: [], added: [] });
  });
});

describe('isPlanDowngrade (M6: bajar se aplica al final del periodo pagado)', () => {
  it('más barato al mes es bajar; más caro, subir', () => {
    expect(isPlanDowngrade({ currentMonthly: 149, nextMonthly: 79, featuresLost: 3 })).toBe(true);
    expect(isPlanDowngrade({ currentMonthly: 79, nextMonthly: 149, featuresLost: 0 })).toBe(false);
  });
  it('al mismo precio, bajar solo si pierde funciones', () => {
    expect(isPlanDowngrade({ currentMonthly: 79, nextMonthly: 79, featuresLost: 1 })).toBe(true);
    expect(isPlanDowngrade({ currentMonthly: 79, nextMonthly: 79, featuresLost: 0 })).toBe(false);
  });
});
