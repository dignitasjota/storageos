import { addonBillingMessage } from '../addon-billing-message';
import { addonDunningPlan, remindedToday } from '../addon-dunning';

const payment = {
  cardEnabled: true,
  bizumEnabled: false,
  transferIban: 'ES12 3456 7890 1234 5678 9012',
  transferConcept: 'TrasterOS demo',
  contactEmail: 'cobros@trasteros.pro',
};

describe('addonBillingMessage', () => {
  it('al contratar: importe, cómo pagar y cómo darlo de baja', () => {
    const m = addonBillingMessage({
      kind: 'contracted',
      tenantName: 'Trasteros <Demo>',
      addons: [{ name: 'Web Premium', months: 1, amount: 18 }],
      since: null,
      suspendOn: null,
      payment,
      link: 'https://trasteros.pro/settings/saas-billing',
    });
    expect(m.subject).toContain('Web Premium');
    expect(m.text).toContain('con tarjeta en Ajustes');
    expect(m.text).toContain('ES12 3456');
    expect(m.text).toContain('final del mes pagado');
    expect(m.html).not.toContain('<Demo>');
  });

  it('recordatorio: total y fecha de la suspensión del extra', () => {
    const m = addonBillingMessage({
      kind: 'reminder_2',
      tenantName: 'Demo',
      addons: [
        { name: 'A', months: 2, amount: 20 },
        { name: 'B', months: 1, amount: 8 },
      ],
      since: new Date('2026-05-01T10:00:00Z'),
      suspendOn: new Date('2026-06-20T10:00:00Z'),
      payment: { ...payment, cardEnabled: false, transferIban: null },
      link: 'https://x',
    });
    expect(m.subject.startsWith('Segundo aviso')).toBe(true);
    expect(m.text).toContain('(2 meses)');
    expect(m.text).toMatch(/Total: 28/);
    expect(m.text).toContain('se desactivará');
    expect(m.text).toContain('cobros@trasteros.pro');
  });
});

describe('addonDunningPlan', () => {
  const settings = { reminder1Days: 3, reminder2Days: 10, suspendDays: 21, enabledAt: null };
  const since = new Date('2026-05-01T10:00:00Z');
  const now = new Date('2026-06-15T10:00:00Z');

  it('sin recordatorios: el primero, nunca la suspensión', () => {
    const plan = addonDunningPlan(
      settings,
      since,
      { reminder1At: null, reminder2At: null, remindersFor: null },
      now,
    );
    expect(plan.next).toBe('reminder_1');
  });

  it('los recordatorios de otra deuda (pagó algún mes) no cuentan', () => {
    const marks = {
      reminder1At: new Date('2026-05-05T10:00:00Z'),
      reminder2At: new Date('2026-05-15T10:00:00Z'),
      remindersFor: new Date('2026-04-01T10:00:00Z'),
    };
    expect(addonDunningPlan(settings, since, marks, now).next).toBe('reminder_1');
    expect(addonDunningPlan(settings, since, { ...marks, remindersFor: since }, now).next).toBe(
      'suspend',
    );
  });

  it('remindedToday: uno al día como mucho', () => {
    expect(remindedToday([{ reminder1At: now, reminder2At: null, remindersFor: since }], now)).toBe(
      true,
    );
    expect(
      remindedToday(
        [{ reminder1At: new Date('2026-06-14T10:00:00Z'), reminder2At: null, remindersFor: since }],
        now,
      ),
    ).toBe(false);
  });
});
