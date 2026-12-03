import { dunningMessage, readableCardError, sepaBounceMessage } from '../platform-dunning-message';

import type { DunningMessageInput } from '../platform-dunning-message';

const base: DunningMessageInput = {
  kind: 'reminder_1',
  tenantName: 'Trasteros <García>',
  planName: 'Starter',
  amount: 237,
  periods: 3,
  periodMonths: 1,
  since: new Date('2026-08-01T10:00:00Z'),
  daysOverdue: 75,
  billingMode: 'manual',
  sepaBounced: false,
  mandateSigned: false,
  cardError: null,
  suspendOn: new Date('2026-08-22T10:00:00Z'),
  payment: {
    cardEnabled: true,
    bizumEnabled: false,
    transferIban: 'ES91 2100 0418 4502 0005 1332',
    transferConcept: 'TrasterOS garcia',
    contactEmail: 'cobros@trasteros.pro',
  },
  link: 'https://trasteros.pro/settings/saas-billing',
};

describe('dunningMessage', () => {
  it('lleva el importe con las cuotas, cómo pagar, la marca y escapa el nombre', () => {
    const m = dunningMessage(base);
    expect(m.subject).toContain('237,00');
    expect(m.text).toContain('3 cuotas');
    expect(m.text).toContain('con tarjeta en Ajustes');
    expect(m.text).not.toContain('Bizum');
    expect(m.text).toContain('IBAN ES91 2100 0418 4502 0005 1332');
    expect(m.text).toContain('«TrasterOS garcia»');
    expect(m.text).not.toContain('respóndenos');
    expect(m.html).toContain('Trasteros &lt;García&gt;');
    expect(m.html).not.toContain('<García>');
    // Marco de la marca.
    expect(m.html).toContain('<!doctype html>');
    expect(m.html).toContain('Software de gestión de trasteros');
  });

  it('el primer y el segundo recordatorio son distintos y dicen cuándo se suspende', () => {
    const r1 = dunningMessage(base);
    const r2 = dunningMessage({ ...base, kind: 'reminder_2' });
    expect(r1.subject).not.toBe(r2.subject);
    expect(r2.subject).toContain('Segundo aviso');
    expect(r1.text).toContain('22 de agosto de 2026');
    expect(r2.text).toContain('Si no está pagada antes del 22 de agosto de 2026');
  });

  it('una cuota anual se nombra como tal', () => {
    expect(dunningMessage({ ...base, periods: 1, periodMonths: 12 }).text).toContain(
      'la cuota anual',
    );
  });

  it('solo ofrece lo que existe: sin TPV ni IBAN, remite al contacto', () => {
    const m = dunningMessage({
      ...base,
      payment: { ...base.payment, cardEnabled: false, transferIban: null },
    });
    expect(m.text).not.toContain('tarjeta');
    expect(m.text).toContain('cobros@trasteros.pro');
  });

  it('SEPA no ofrece tarjeta; sin mandato pide firmarlo; devuelto lo explica', () => {
    const noMandate = dunningMessage({
      ...base,
      billingMode: 'sepa',
      payment: { ...base.payment, cardEnabled: false },
    });
    expect(noMandate.text).toContain('falta firmar la orden de domiciliación');
    expect(noMandate.text).not.toContain('con tarjeta');
    const bounced = dunningMessage({
      ...base,
      billingMode: 'sepa',
      sepaBounced: true,
      mandateSigned: true,
      payment: { ...base.payment, cardEnabled: false },
    });
    expect(bounced.text).toContain('devuelto el adeudo');
  });

  it('Redsys explica el rechazo sin códigos y Stripe no promete reintentos', () => {
    const r = dunningMessage({
      ...base,
      billingMode: 'redsys',
      cardError: 'Denegada por el banco (0116)',
    });
    expect(r.text).toContain('no hay saldo suficiente');
    expect(r.text).not.toContain('0116');
    const s = dunningMessage({ ...base, billingMode: 'stripe' });
    expect(s.text).toContain('Gestionar suscripción');
    expect(s.text).not.toContain('se reintenta solo');
  });

  it('suspensión: asunto, botón y sin fecha de suspensión', () => {
    const s = dunningMessage({ ...base, kind: 'suspended', suspendOn: null });
    expect(s.subject).toContain('suspendida');
    expect(s.html).toContain('Pagar y reactivar');
    expect(s.text).not.toContain('Si ya lo has pagado');
    const still = dunningMessage({ ...base, kind: 'still_suspended', suspendOn: null });
    expect(still.subject).toContain('sigue suspendida');
  });
});

describe('readableCardError', () => {
  it('traduce los códigos y deja un texto genérico si no lo conoce', () => {
    expect(readableCardError('Redsys 0101')).toBe('la tarjeta ha caducado');
    expect(readableCardError('Denegada por el banco (0190)')).toBe(
      'el banco ha rechazado el cobro',
    );
    expect(readableCardError(null)).toBeNull();
  });
});

describe('sepaBounceMessage', () => {
  it('avisa de la devolución con la marca', () => {
    const m = sepaBounceMessage({
      tenantName: 'T',
      amount: 79,
      payment: base.payment,
      link: base.link,
    });
    expect(m.subject).toContain('devuelto');
    expect(m.text).toContain('79,00');
    expect(m.html).toContain('<!doctype html>');
  });
});
