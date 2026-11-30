import { describe, expect, it } from 'vitest';

import {
  grossMonthlyPrice,
  pricesPageFaqs,
  pricesPageGroups,
  pricesPageSummary,
  type PricesPageFacilityInput,
} from './prices-page';

const facility = (over: Partial<PricesPageFacilityInput> = {}): PricesPageFacilityInput => ({
  id: 'f1',
  name: 'Mislata',
  city: 'Mislata',
  publicSlug: 'mislata',
  unitTypes: [
    { id: 'l', name: 'Grande', available: 0, priceMonthly: 100, taxRate: 21, areaM2: 10 },
    { id: 's', name: 'Pequeño', available: 5, priceMonthly: 50, taxRate: 21, areaM2: 2 },
    { id: 'm', name: 'Mediano', available: 2, priceMonthly: 70, taxRate: 21, areaM2: 4 },
  ],
  ...over,
});

describe('grossMonthlyPrice', () => {
  it('aplica el IVA real del tipo y redondea al céntimo', () => {
    expect(grossMonthlyPrice(49.99, 21)).toBe(60.49);
    expect(grossMonthlyPrice(300, 0)).toBe(300);
    expect(grossMonthlyPrice(100, 10)).toBe(110);
  });
});

describe('pricesPageGroups', () => {
  it('agrupa por local, ordena por tamaño y marca la disponibilidad', () => {
    const [g] = pricesPageGroups([facility()]);
    expect(g?.rows.map((r) => r.unitTypeId)).toEqual(['s', 'm', 'l']);
    expect(g?.rows.map((r) => r.status)).toEqual(['available', 'few', 'sold_out']);
    expect(g?.rows[0]?.grossMonthly).toBe(60.5);
  });

  it('deja fuera los locales sin tamaños', () => {
    expect(pricesPageGroups([facility({ unitTypes: [] })])).toEqual([]);
  });

  it('solo pone fianza si el tamaño la tiene', () => {
    const [g] = pricesPageGroups([
      facility({
        unitTypes: [
          { id: 'a', name: 'A', available: 1, priceMonthly: 10, taxRate: 21, areaM2: 1 },
          {
            id: 'b',
            name: 'B',
            available: 1,
            priceMonthly: 10,
            taxRate: 21,
            areaM2: 2,
            depositAmount: 0,
          },
          {
            id: 'c',
            name: 'C',
            available: 1,
            priceMonthly: 10,
            taxRate: 21,
            areaM2: 3,
            depositAmount: 60,
          },
        ],
      }),
    ]);
    expect(g?.rows.map((r) => r.depositAmount)).toEqual([null, null, 60]);
  });
});

describe('pricesPageSummary', () => {
  it('null sin tamaños', () => {
    expect(pricesPageSummary([])).toBeNull();
  });

  it('resume precios, medidas, ciudades e IVA', () => {
    const s = pricesPageSummary(
      pricesPageGroups([
        facility(),
        facility({
          id: 'f2',
          name: 'Norte',
          city: 'Valencia',
          unitTypes: [
            { id: 'x', name: 'XL', available: 3, priceMonthly: 150, taxRate: 21, areaM2: null },
          ],
        }),
      ]),
    );
    expect(s).toMatchObject({
      facilityCount: 2,
      cities: ['Mislata', 'Valencia'],
      sizeCount: 4,
      availableSizeCount: 3,
      soldOutCount: 1,
      minPrice: 60.5,
      maxPrice: 181.5,
      minArea: 2,
      maxArea: 10,
      sharedTaxRate: 21,
      anyExempt: false,
      minDeposit: null,
    });
  });

  it('sin IVA común si hay viviendas exentas', () => {
    const s = pricesPageSummary(
      pricesPageGroups([
        facility({
          unitTypes: [
            { id: 'v', name: 'Vivienda', available: 1, priceMonthly: 500, taxRate: 0, areaM2: 40 },
            { id: 't', name: 'Trastero', available: 1, priceMonthly: 50, taxRate: 21, areaM2: 2 },
          ],
        }),
      ]),
    );
    expect(s?.sharedTaxRate).toBeNull();
    expect(s?.anyExempt).toBe(true);
  });
});

describe('pricesPageFaqs', () => {
  const conditions = { moveOutEndOfMonth: true, depositReturnDays: 15 };

  it('sin datos, ninguna pregunta', () => {
    expect(pricesPageFaqs(null, conditions)).toEqual([]);
  });

  it('sin fianza en ningún tamaño no habla de fianza', () => {
    const s = pricesPageSummary(pricesPageGroups([facility()]));
    const kinds = pricesPageFaqs(s, conditions).map((f) => f.kind);
    expect(kinds).toEqual(['cost', 'vat', 'move_out', 'sold_out']);
  });

  it('con fianza, la fianza y su devolución', () => {
    const s = pricesPageSummary(
      pricesPageGroups([
        facility({
          unitTypes: [
            {
              id: 'a',
              name: 'A',
              available: 4,
              priceMonthly: 50,
              taxRate: 21,
              areaM2: 2,
              depositAmount: 50,
            },
          ],
        }),
      ]),
    );
    const faqs = pricesPageFaqs(s, conditions);
    expect(faqs.map((f) => f.kind)).toEqual([
      'cost',
      'vat',
      'deposit',
      'deposit_return',
      'move_out',
    ]);
    expect(faqs.find((f) => f.kind === 'deposit')?.values).toMatchObject({
      minDeposit: 50,
      sameDeposit: true,
      allSizes: true,
    });
    expect(faqs.find((f) => f.kind === 'deposit_return')?.values.days).toBe(15);
  });

  it('sin condiciones del negocio no habla de la baja ni de la devolución', () => {
    const s = pricesPageSummary(pricesPageGroups([facility()]));
    const kinds = pricesPageFaqs(s).map((f) => f.kind);
    expect(kinds).not.toContain('move_out');
    expect(kinds).not.toContain('deposit_return');
  });

  it('con viviendas no da las condiciones del contrato de trastero', () => {
    const s = pricesPageSummary(
      pricesPageGroups([
        facility({
          unitTypes: [
            {
              id: 'v',
              name: 'Vivienda',
              available: 1,
              priceMonthly: 500,
              taxRate: 0,
              areaM2: 40,
              depositAmount: 500,
            },
          ],
        }),
      ]),
    );
    const kinds = pricesPageFaqs(s, conditions).map((f) => f.kind);
    expect(kinds).toEqual(['cost', 'deposit']);
  });

  it('sin medidas no da el rango de m²', () => {
    const s = pricesPageSummary(
      pricesPageGroups([
        facility({
          unitTypes: [
            { id: 'a', name: 'A', available: 4, priceMonthly: 50, taxRate: 21, areaM2: null },
          ],
        }),
      ]),
    );
    const cost = pricesPageFaqs(s)[0];
    expect(cost?.values).not.toHaveProperty('minArea');
    expect(cost?.values.samePrice).toBe(true);
  });
});
