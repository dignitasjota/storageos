import {
  cardExpiryNoticeMessage,
  cardLabel,
  chargeFailedNoticeMessage,
} from '../platform-redsys/platform-redsys-card-notice-message';
import {
  redsysOrderOutcome,
  redsysOrderViewStatus,
} from '../platform-redsys/platform-redsys-outcome';

const NOW = new Date('2027-03-10T10:00:00Z');
const base = {
  status: 'failed',
  kind: 'auto',
  dsResponse: '0116',
  createdAt: new Date('2027-03-10T05:00:00Z'),
  paymentId: null,
  registerError: null,
  amountCents: 4900,
};

describe('estado y resultado de un pedido del TPV', () => {
  it('cobro sin respuesta: «cobrando» antes de 48 h y «sin respuesta» después', () => {
    const charging = { ...base, status: 'charging', dsResponse: null };
    expect(redsysOrderViewStatus(charging, NOW)).toBe('charging');
    const old = { ...charging, createdAt: new Date('2027-03-07T10:00:00Z') };
    expect(redsysOrderViewStatus(old, NOW)).toBe('unanswered');
    expect(redsysOrderOutcome(old, NOW)).toMatch(/48 h/);
  });

  it('cobrado sin registrar y tenant de baja', () => {
    const paid = { ...base, status: 'paid', dsResponse: '0000' };
    expect(redsysOrderViewStatus(paid, NOW)).toBe('unregistered');
    expect(redsysOrderOutcome({ ...paid, registerError: 'tenant_cancelled' }, NOW)).toMatch(/baja/);
    expect(redsysOrderOutcome({ ...paid, paymentId: 'p' }, NOW)).toBe(
      'Cobrado con la tarjeta guardada',
    );
    expect(redsysOrderOutcome({ ...paid, paymentId: 'p', dsResponse: 'manual' }, NOW)).toMatch(
      /a mano/,
    );
  });

  it('rechazos en palabras', () => {
    expect(redsysOrderOutcome(base, NOW)).toBe('No hay saldo suficiente');
    expect(redsysOrderOutcome({ ...base, dsResponse: '9915', kind: 'redirect' }, NOW)).toMatch(
      /canceló/,
    );
    expect(redsysOrderOutcome({ ...base, dsResponse: 'SIS0051' }, NOW)).toBe(
      'Error del TPV (SIS0051)',
    );
    expect(redsysOrderOutcome({ ...base, dsResponse: 'sin respuesta' }, NOW)).toMatch(
      /no respondió/,
    );
    expect(redsysOrderOutcome({ ...base, dsResponse: '' }, NOW)).toMatch(/sin código/);
    expect(redsysOrderOutcome({ ...base, status: 'pending', dsResponse: null }, NOW)).toBeNull();
  });
});

describe('avisos al tenant del cobro con tarjeta', () => {
  it('nombre de la tarjeta', () => {
    expect(cardLabel({ brand: 'visa', last4: '4242' })).toBe('Visa ···· 4242');
    expect(cardLabel({ brand: null, last4: null })).toBe('tu tarjeta');
  });

  it('primer rechazo: motivo, importe y día del reintento', () => {
    const m = chargeFailedNoticeMessage({
      tenantName: 'Trasteros <Ana>',
      card: { brand: 'visa', last4: '4242' },
      amount: 59.29,
      reason: 'no hay saldo suficiente',
      retryAt: new Date('2027-03-12T05:00:00Z'),
      attemptsLeft: 2,
      link: 'https://app.example/settings/saas-billing',
    });
    expect(m.subject).toBe('No hemos podido cobrar tu suscripción con Visa ···· 4242');
    expect(m.text).toContain('no hay saldo suficiente');
    expect(m.text).toContain('12 de marzo de 2027');
    expect(m.text).toContain('quedan 2 intentos');
    expect(m.text).toMatch(/59,29/);
    // Sin motivo conocido no repite «el banco ha rechazado».
    const generic = chargeFailedNoticeMessage({
      tenantName: 'Ana',
      card: { brand: null, last4: '4242' },
      amount: 10,
      reason: 'el banco ha rechazado el cobro',
      retryAt: null,
      attemptsLeft: 0,
      link: 'https://app.example/settings/saas-billing',
    });
    expect(generic.text).toContain('sin decirnos el motivo');
    expect(generic.text).toContain('No lo volveremos a intentar');
    // El nombre del tenant va escapado en el HTML.
    expect(m.html).toContain('Trasteros &lt;Ana&gt;');
  });

  it('tarjeta que caduca y caducada', () => {
    const soon = cardExpiryNoticeMessage({
      tenantName: 'Ana',
      card: { brand: 'mastercard', last4: '0003' },
      expiresOn: '2027-03-31',
      expired: false,
      nextChargeAt: new Date('2027-04-01T04:00:00Z'),
      link: 'https://app.example/settings/saas-billing',
    });
    expect(soon.subject).toContain('caduca el 31 de marzo de 2027');
    expect(soon.text).toContain('1 de abril de 2027');
    const gone = cardExpiryNoticeMessage({
      tenantName: 'Ana',
      card: { brand: null, last4: '0003' },
      expiresOn: '2027-02-28',
      expired: true,
      nextChargeAt: null,
      link: 'https://app.example/settings/saas-billing',
    });
    expect(gone.subject).toContain('ha caducado');
  });
});
