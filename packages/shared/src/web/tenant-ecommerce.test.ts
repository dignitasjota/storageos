import { describe, expect, it } from 'vitest';

import {
  facilityItems,
  parseBookingLink,
  purchaseLineKind,
  refundValue,
  tenantEventPayload,
  tenantPurchase,
} from './tenant-ecommerce';

const TYPE = '01900000-0000-7000-8000-000000000001';
const facilities = [
  {
    id: '01900000-0000-7000-8000-0000000000aa',
    publicSlug: 'mislata',
    name: 'GUÁRDALO Mislata',
    unitTypes: [
      { id: TYPE, name: 'Pequeño', areaM2: 2.1, priceMonthly: 50, taxRate: 21 },
      { id: TYPE, name: 'Pequeño', areaM2: 3, priceMonthly: 60, taxRate: 21 },
    ],
  },
];
const purchase = {
  transactionId: 'a'.repeat(32),
  currency: 'EUR',
  unit: { typeId: TYPE, typeName: 'Pequeño', areaM2: 2.1, housing: false },
  facility: facilities[0]!,
  monthlyPrice: 50,
  coupon: null,
};

describe('compra', () => {
  it('paga 2 y disfruta 3: value es lo pagado sin IVA y la fianza no cuenta', () => {
    const p = tenantPurchase({
      ...purchase,
      coupon: 'APERTURA',
      months: 3,
      freeMonths: 1,
      lines: [
        { kind: 'rent', netCents: 10000, taxCents: 2100 },
        { kind: 'rent', netCents: 0, taxCents: 0 },
        { kind: 'deposit', netCents: 5000, taxCents: 0 },
      ],
    });
    expect(p).toMatchObject({
      value: 100,
      tax: 21,
      currency: 'EUR',
      coupon: 'APERTURA',
      rental_period_months: 3,
      prepaid_months: 2,
      free_months: 1,
      monthly_rental_price: 50,
      facility_id: 'mislata',
    });
    expect(p.items).toEqual([
      expect.objectContaining({
        item_id: `${TYPE}@2.1`,
        item_category: 'Trasteros',
        item_variant: '2.1 m2',
        price: 50,
        quantity: 2,
      }),
    ]);
  });

  it('con descuento y servicio: los artículos suman el value', () => {
    const p = tenantPurchase({
      ...purchase,
      months: 3,
      freeMonths: 0,
      lines: [
        { kind: 'rent', netCents: 12000, taxCents: 2520 },
        { kind: 'service', netCents: 1500, taxCents: 315 },
      ],
    });
    const items = p.items as { price: number; quantity: number; discount?: number }[];
    expect(p.value).toBe(135);
    expect(items.reduce((s, i) => s + i.price * i.quantity, 0)).toBe(135);
    expect(items[0]!.discount).toBe(10);
  });

  it('pago prorrateado: una unidad y sin inventar meses', () => {
    const p = tenantPurchase({
      ...purchase,
      months: null,
      freeMonths: 0,
      lines: [{ kind: 'rent', netCents: 1613, taxCents: 339 }],
    });
    expect(p.value).toBe(16.13);
    expect(p).not.toHaveProperty('rental_period_months');
    expect((p.items as { quantity: number }[])[0]!.quantity).toBe(1);
  });

  it('líneas de la factura y parte devuelta', () => {
    expect(purchaseLineKind('Fianza del trastero A-01')).toBe('deposit');
    expect(purchaseLineKind('Protección de contenido — Básico')).toBe('service');
    expect(purchaseLineKind('Alquiler CT-2026-00001')).toBe('rent');
    expect(refundValue({ refunded: 60.5, invoiceTotal: 121, purchaseValue: 100 })).toBe(50);
    expect(refundValue({ refunded: 500, invoiceTotal: 121, purchaseValue: 100 })).toBe(100);
  });
});

describe('enlaces de reserva', () => {
  const base = 'https://guardalobox.es';
  it('tamaño elegido por local y m²', () => {
    const l = parseBookingLink(
      `/reservar/mislata?unitTypeId=${TYPE}&areaM2=3&coupon=APERTURA`,
      base,
      facilities,
    );
    expect(l?.item).toMatchObject({ item_id: `${TYPE}@3`, price: 60 });
    expect(l?.coupon).toBe('APERTURA');
    expect(
      parseBookingLink(
        `https://trasteros.pro/book/guardalo?facilityId=${facilities[0]!.id}&unitTypeId=${TYPE}&areaM2=2.1`,
        base,
        facilities,
      )?.item?.item_variant,
    ).toBe('2.1 m2');
  });

  it('lista de espera, reserva sin tamaño y otros enlaces', () => {
    expect(
      parseBookingLink(`/reservar?unitTypeId=${TYPE}&waitlist=1`, base, facilities)?.item,
    ).toBeNull();
    expect(parseBookingLink('/reservar/l/en', base, facilities)).toMatchObject({ item: null });
    expect(parseBookingLink('/precios', base, facilities)).toBeNull();
    expect(parseBookingLink('#tamanos', base, facilities)).toBeNull();
  });
});

describe('datos que salen a GA4', () => {
  it('solo los parámetros del evento y nada personal', () => {
    expect(
      tenantEventPayload('generate_lead', {
        contact_method: 'form',
        lead_source: 'ana@correo.es',
        email: 'ana@correo.es',
        value: 10,
      } as never),
    ).toEqual({ contact_method: 'form' });
  });

  it('artículos solo en los eventos que los llevan', () => {
    const items = facilityItems(facilities);
    expect(tenantEventPayload('view_item_list', {}, items).items).toHaveLength(2);
    expect(tenantEventPayload('click_phone', {}, items)).toEqual({});
  });
});
