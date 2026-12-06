import { describe, expect, it } from 'vitest';

import {
  DEFAULT_EMAIL_HEALTH_THRESHOLDS,
  emailHealthAlertText,
  emailHealthAlerts,
  emailHealthRates,
  emailHealthRow,
  emailProviderLabel,
  formatHealthRate,
  ResendPlatformEmailSchema,
  UpdateEmailHealthSettingsSchema,
  type EmailHealthCounts,
} from './email-health';

const counts = (c: Partial<EmailHealthCounts>): EmailHealthCounts => ({
  total: 0,
  sent: 0,
  delivered: 0,
  bounced: 0,
  failed: 0,
  complained: 0,
  suppressed: 0,
  ...c,
});

const t = DEFAULT_EMAIL_HEALTH_THRESHOLDS;

describe('salud de la entrega', () => {
  it('las tasas van sobre los correos que salieron (sin los bloqueados)', () => {
    expect(emailHealthRates(counts({ total: 110, sent: 100, bounced: 4, suppressed: 10 }))).toEqual(
      { bounceRate: 4, complaintRate: 0, failureRate: 0 },
    );
    expect(emailHealthRates(counts({ total: 3, sent: 0, suppressed: 3 }))).toEqual({
      bounceRate: null,
      complaintRate: null,
      failureRate: null,
    });
  });

  it('pasa de un umbral solo con el volumen mínimo', () => {
    const row = (c: Partial<EmailHealthCounts>) =>
      emailHealthRow({ key: 'platform', scope: 'platform', label: 'Plataforma' }, counts(c), t);
    // 1 rebote de 10 es un 10 %, pero son muy pocos correos.
    expect(row({ total: 10, sent: 10, bounced: 1 }).over).toEqual([]);
    expect(row({ total: 100, sent: 100, bounced: 4, complained: 1 }).over).toEqual([
      'bounce',
      'complaint',
    ]);
    // Justo en el umbral no avisa.
    expect(row({ total: 100, sent: 100, bounced: 3 }).over).toEqual([]);
  });

  it('avisa del total, de cada proveedor y de los tenants, no de cada tipo; quejas primero', () => {
    const rows = [
      emailHealthRow(
        { key: 'platform', scope: 'platform', label: 'Plataforma' },
        counts({ total: 200, sent: 200, bounced: 10, complained: 1 }),
        t,
      ),
      emailHealthRow(
        { key: 'kind:invoice', scope: 'kind', label: 'Factura' },
        counts({ total: 100, sent: 100, bounced: 20 }),
        t,
      ),
      emailHealthRow(
        { key: 'provider:brevo', scope: 'provider', label: 'Brevo' },
        counts({ total: 100, sent: 100, failed: 9 }),
        t,
      ),
    ];
    const alerts = emailHealthAlerts(rows, t);
    expect(alerts.map((a) => a.key)).toEqual([
      'platform:complaint',
      'platform:bounce',
      'provider:brevo:failure',
    ]);
    expect(emailHealthAlertText(alerts[1]!)).toBe(
      'Plataforma: 5 % de rebotes (umbral 3 %) · 10 de 200 correos',
    );
  });

  it('formatos y validaciones', () => {
    expect(formatHealthRate(null)).toBe('—');
    expect(formatHealthRate(0.125)).toBe('0,13 %');
    expect(formatHealthRate(3.25)).toBe('3,3 %');
    expect(emailProviderLabel('brevo')).toBe('Brevo');
    expect(emailProviderLabel(null)).toBe('Sin proveedor');
    expect(UpdateEmailHealthSettingsSchema.safeParse({ ...t, bouncePct: 0 }).success).toBe(false);
    expect(UpdateEmailHealthSettingsSchema.safeParse(t).success).toBe(true);
    expect(ResendPlatformEmailSchema.parse({ to: ' Ana@Gmail.com ' })).toEqual({
      to: 'ana@gmail.com',
    });
    expect(ResendPlatformEmailSchema.safeParse({ to: 'nope' }).success).toBe(false);
  });
});
