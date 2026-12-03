import { describe, expect, it } from 'vitest';

import {
  addonNameFromPaymentDescription,
  addonPaymentDescription,
  isAddonPaymentDescription,
  platformInvoiceNet,
  platformInvoiceTotals,
  platformSubscriptionConcept,
} from './platform-invoices';

const inv = (total: number, method: string | null = null, rectifies?: number) => ({
  baseAmount: Math.round((total / 1.21) * 100) / 100,
  taxAmount: Math.round((total - Math.round((total / 1.21) * 100) / 100) * 100) / 100,
  total,
  correctionMethod: method,
  rectifies:
    rectifies === undefined
      ? null
      : {
          baseAmount: Math.round((rectifies / 1.21) * 100) / 100,
          taxAmount:
            Math.round((rectifies - Math.round((rectifies / 1.21) * 100) / 100) * 100) / 100,
          total: rectifies,
        },
});

describe('neto de las facturas de suscripción', () => {
  it('una factura cuenta entera y un abono resta', () => {
    expect(platformInvoiceNet(inv(49)).total).toBe(49);
    expect(platformInvoiceNet(inv(-20, 'differences')).total).toBe(-20);
  });

  it('una sustitutiva con los mismos importes no suma nada', () => {
    const net = platformInvoiceNet(inv(49, 'substitution', 49));
    expect(net).toEqual({ base: 0, tax: 0, total: 0, counts: false });
  });

  it('sustituida y después abonada: el neto es cero, sin contar dos veces', () => {
    // Original (sigue contando en su fecha) + sustitutiva (diferencia 0) + abono.
    const totals = platformInvoiceTotals([
      inv(49),
      inv(49, 'substitution', 49),
      inv(-49, 'differences'),
    ]);
    expect(totals.invoiced).toMatchObject({ count: 1, total: 49 });
    expect(totals.credited).toMatchObject({ count: 1, total: -49 });
    expect(totals.net.total).toBe(0);
    expect(totals.net.base + totals.net.tax).toBe(0);
  });

  it('el concepto legal no usa la nota interna del pago', () => {
    expect(
      platformSubscriptionConcept({ description: 'Recibo 23, lo trajo Paco', planName: 'Pro' }),
    ).toBe('Suscripción a TrasterOS, plan Pro');
    expect(
      platformSubscriptionConcept({
        description: 'Remesa SEPA plataforma Remesa B · E2E-1',
        planName: null,
      }),
    ).toBe('Suscripción a TrasterOS');
    expect(platformSubscriptionConcept({ description: 'Add-on: Cámaras', planName: 'Pro' })).toBe(
      'Extra de TrasterOS: Cámaras',
    );
    expect(platformSubscriptionConcept({ description: 'Extra: Cámaras', planName: 'Pro' })).toBe(
      'Extra de TrasterOS: Cámaras',
    );
  });

  it('reconoce el pago de un extra con la descripción nueva y la antigua', () => {
    expect(addonPaymentDescription(' IA ampliada ')).toBe('Extra: IA ampliada');
    expect(addonNameFromPaymentDescription('Extra: IA ampliada')).toBe('IA ampliada');
    expect(addonNameFromPaymentDescription('Add-on: IA ampliada')).toBe('IA ampliada');
    expect(addonNameFromPaymentDescription('Extra vendido: IA')).toBeNull();
    expect(isAddonPaymentDescription('Recibo 23')).toBe(false);
    expect(isAddonPaymentDescription(null)).toBe(false);
  });
});
