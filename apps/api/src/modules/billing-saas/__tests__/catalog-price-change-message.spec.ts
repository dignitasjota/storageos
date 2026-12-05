import {
  priceChangeCancelledMessage,
  priceChangeNoticeMessage,
} from '../catalog-price-change-message';

describe('aviso de cambio de precio', () => {
  const base = {
    tenantName: 'Trasteros <García>',
    kind: 'plan' as const,
    itemName: 'Pro',
    cycle: 'monthly' as const,
    oldPrice: 79,
    newPrice: 99,
    quantity: 1,
    includeVat: true,
    effectiveDate: new Date('2027-02-01T00:00:00Z'),
    viaStripe: false,
    link: 'https://trasteros.pro/settings/saas-billing',
  };

  it('una subida dice los dos precios, la fecha y el derecho a darse de baja', () => {
    const m = priceChangeNoticeMessage(base);
    expect(m.subject).toContain('Cambio de precio de tu plan Pro');
    // `formatEur` separa el símbolo con un espacio duro.
    expect(m.text).toMatch(/79,00\s€/);
    expect(m.text).toMatch(/99,00\s€/);
    expect(m.text).toContain('al mes (IVA incluido)');
    expect(m.text).toContain('darte de baja');
    expect(m.text).toContain('1 de febrero de 2027');
    // El nombre del tenant va escapado en el HTML.
    expect(m.html).toContain('Trasteros &lt;García&gt;');
  });

  it('una bajada no habla de baja; anual y con Stripe lo dicen', () => {
    const m = priceChangeNoticeMessage({
      ...base,
      cycle: 'yearly',
      oldPrice: 990,
      newPrice: 890,
      viaStripe: true,
      includeVat: false,
    });
    expect(m.subject).toContain('Bajamos el precio');
    expect(m.text).not.toContain('darte de baja');
    expect(m.text).toContain('al año (más IVA)');
    expect(m.text).toContain('cobro con tarjeta');
  });

  it('un extra: cancelar el extra; y la anulación', () => {
    const m = priceChangeNoticeMessage({ ...base, kind: 'addon', itemName: 'IA', quantity: 2 });
    expect(m.text).toContain('«IA» (2 unidades)');
    expect(m.text).toContain('cancelar el extra');
    const c = priceChangeCancelledMessage({
      tenantName: 'X',
      kind: 'addon',
      itemName: 'IA',
      effectiveDate: base.effectiveDate,
      link: base.link,
    });
    expect(c.text).toContain('queda anulado');
  });
});
