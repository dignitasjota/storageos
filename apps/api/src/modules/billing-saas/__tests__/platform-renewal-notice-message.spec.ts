import { renewalNoticeMessage as build } from '../platform-renewal-notice-message';

/** Con los espacios duros del formato de moneda como espacios normales. */
const renewalNoticeMessage = (...args: Parameters<typeof build>) => {
  const m = build(...args);
  const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, ' ');
  return { subject: plain(m.subject), text: plain(m.text), html: m.html };
};

const payment = {
  cardEnabled: true,
  bizumEnabled: true,
  transferIban: 'ES91 2100 0418 4502 0005 1332',
  transferConcept: 'TrasterOS garcia',
  contactEmail: 'cobros@trasteros.pro',
};

describe('renewalNoticeMessage', () => {
  it('lleva la fecha, la cuota con su desglose, cómo pagar y escapa el nombre', () => {
    const m = renewalNoticeMessage({
      tenantName: 'Trasteros <García>',
      planName: 'Starter',
      periodEnd: new Date('2026-12-10T10:00:00Z'),
      periodMonths: 1,
      lines: [
        { label: 'Plan Starter', amount: 79 },
        { label: 'Cupón BIENVENIDA', amount: -7.9 },
      ],
      total: 71.1,
      addons: [{ name: 'Seguros', amount: 6.05, date: new Date('2026-12-08T10:00:00Z') }],
      payment,
      link: 'https://trasteros.pro/settings/saas-billing',
    });
    expect(m.subject).toBe('Tu suscripción a TrasterOS vence el 10 de diciembre de 2026: 71,10 €');
    expect(m.text).toContain('cuota del mes que toca es de 71,10 €');
    expect(m.text).toContain('Cupón BIENVENIDA: -7,90 €');
    expect(m.text).toContain('Seguros (vence el 8 de diciembre de 2026): 6,05 €');
    expect(m.text).toContain('con tarjeta o con Bizum en Ajustes');
    expect(m.text).toContain('IBAN ES91 2100 0418 4502 0005 1332');
    expect(m.html).toContain('Trasteros &lt;García&gt;');
    expect(m.html).not.toContain('<García>');
  });

  it('la anual dice «cuota anual» y sin extras no los menciona', () => {
    const m = renewalNoticeMessage({
      tenantName: 'Acme',
      planName: 'Pro',
      periodEnd: new Date('2027-01-05T10:00:00Z'),
      periodMonths: 12,
      lines: [{ label: 'Plan Pro (anual)', amount: 1490 }],
      total: 1490,
      addons: [],
      payment: { ...payment, cardEnabled: false, bizumEnabled: false },
      link: 'https://trasteros.pro/settings/saas-billing',
    });
    expect(m.text).toContain('la cuota anual que toca es de 1.490,00 €');
    expect(m.text).not.toContain('aparte');
    expect(m.text).not.toContain('tarjeta');
  });
});
