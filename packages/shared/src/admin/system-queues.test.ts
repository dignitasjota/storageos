import { describe, expect, it } from 'vitest';

import { isExpiringJob, isJobExpired, JOB_EXPIRY_HOURS } from './system-queues';

const HOUR = 3_600_000;

describe('caducidad de los trabajos de las colas', () => {
  const now = Date.UTC(2026, 11, 11, 12);
  const old = now - (JOB_EXPIRY_HOURS + 1) * HOUR;

  it('caducan correos, mensajes, automatizaciones, recordatorios y cobros automáticos', () => {
    for (const [queue, name] of [
      ['email', 'email.send'],
      ['communications', 'dispatch'],
      ['automations', 'run'],
      ['dunning', 'execute-action'],
      ['payments', 'auto-charge'],
    ] as const) {
      expect(isJobExpired(queue, { name, timestamp: old }, now)).toBe(true);
      expect(isJobExpired(queue, { name, timestamp: now - HOUR }, now)).toBe(false);
    }
  });

  it('lo que debe ejecutarse siempre no caduca nunca', () => {
    for (const [queue, name] of [
      ['billing', 'generate-recurring'],
      ['billing', 'invoice-pdf'],
      ['verifactu', 'send-to-aeat'],
      ['dunning', 'process-invoice'],
      ['webhooks', 'deliver'],
      ['reports', 'generate'],
    ] as const) {
      expect(isExpiringJob(queue, name)).toBe(false);
      expect(isJobExpired(queue, { name, timestamp: 1 }, now)).toBe(false);
    }
  });

  it('un envío programado cuenta desde que tocaba, no desde que se creó', () => {
    const job = { name: 'run', timestamp: now - 200 * HOUR, delay: 199 * HOUR };
    expect(isJobExpired('automations', job, now)).toBe(false);
  });

  it('sin fecha no se descarta nada', () => {
    expect(isJobExpired('email', { name: 'email.send' }, now)).toBe(false);
  });
});
