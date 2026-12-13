import { DelayedError } from 'bullmq';

import { safePostJson } from '../../../common/security/safe-http-post';
import { JOB_WEBHOOK_DELIVER } from '../../queues/queues.module';
import { SlowDestinationGate } from '../slow-destination-gate';
import { WEBHOOK_MAX_ATTEMPTS, webhookRetryDelay } from '../webhook-limits';
import { WebhooksProcessor } from '../webhooks.processor';

import type { WebhooksService } from '../webhooks.service';
import type { Job } from 'bullmq';

jest.mock('../../../common/security/safe-http-post', () => ({
  safePostJson: jest.fn(),
  checkOutboundUrlShape: jest.fn(),
  UnsafeDestinationError: class extends Error {},
}));

const post = safePostJson as jest.Mock;

function rowFor(webhookId: string) {
  return {
    id: `delivery-${webhookId}`,
    webhookId,
    eventType: 'invoice.paid',
    payload: { a: 1 },
    status: 'pending',
    attempts: 0,
    webhook: {
      isActive: true,
      revokedAt: null,
      url: 'https://example.test/h',
      secret: 'x',
      tenantId: 't',
      previousSecret: null,
      previousSecretExpiresAt: null,
      tenant: { status: 'active', deletedAt: null },
    },
  };
}

function build() {
  const service = {
    findDeliveryForProcessing: jest.fn(async (id: string) => rowFor(id)),
    decryptWebhookSecret: jest.fn(() => 'secret'),
    markDeliveryAttempt: jest.fn(),
    markDeliverySuccess: jest.fn(),
  };
  return { service, processor: new WebhooksProcessor(service as unknown as WebhooksService) };
}

function job(webhookId: string, attemptsMade = 0, attempts = 5) {
  return {
    name: JOB_WEBHOOK_DELIVER,
    data: { deliveryId: webhookId, tenantId: 't' },
    attemptsMade,
    opts: { attempts },
    moveToDelayed: jest.fn(),
  } as unknown as Job<{ deliveryId: string; tenantId: string }> & { moveToDelayed: jest.Mock };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('WebhooksProcessor', () => {
  afterEach(() => jest.restoreAllMocks());

  it('un servidor colgado no ocupa más de dos huecos: lo demás espera y los sanos pasan', async () => {
    const { processor } = build();
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    // Primer envío: tarda 10 s en fallar.
    post.mockImplementationOnce(async () => {
      now += 10_000;
      throw new Error('timeout');
    });
    await expect(processor.process(job('hung'), 'tk')).rejects.toThrow('timeout');

    // Ya se sabe que va lento: solo dos a la vez.
    const pending: Array<() => void> = [];
    post.mockImplementation(
      () => new Promise((resolve) => pending.push(() => resolve({ status: 200, text: '' }))),
    );
    const first = processor.process(job('hung'), 'tk');
    const second = processor.process(job('hung'), 'tk');
    await tick();
    const third = job('hung');
    await expect(processor.process(third, 'tk')).rejects.toBeInstanceOf(DelayedError);
    expect(third.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tk');

    // Otro negocio no espera a nadie.
    const healthy = processor.process(job('healthy'), 'tk');
    await tick();
    expect(pending).toHaveLength(3);
    pending.forEach((done) => done());
    await Promise.all([first, second, healthy]);
  });

  it('un trabajo antiguo de 3 intentos queda fallido en el tercero (no «pendiente»)', async () => {
    const { processor, service } = build();
    post.mockResolvedValue({ status: 500, text: 'oops' });
    await processor.process(job('w', 2, 3), 'tk');
    expect(service.markDeliveryAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ isFinal: true, attempts: 3 }),
    );
  });

  it('una redirección no se reintenta y dice a dónde lleva', async () => {
    const { processor, service } = build();
    post.mockResolvedValue({ status: 301, text: '', location: 'https://nuevo.test/h' });
    await processor.process(job('w'), 'tk');
    expect(service.markDeliveryAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        isFinal: true,
        errorMessage: expect.stringContaining('https://nuevo.test/h'),
      }),
    );
  });

  it('si no se puede firmar, el envío queda fallido en vez de pendiente para siempre', async () => {
    const { processor, service } = build();
    service.decryptWebhookSecret.mockImplementation(() => {
      throw new Error('bad envelope');
    });
    await processor.process(job('w'), 'tk');
    expect(service.markDeliveryAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ isFinal: true }),
    );
  });
});

describe('SlowDestinationGate', () => {
  it('los destinos lentos de un negocio ocupan dos huecos, tengan los webhooks que tengan', () => {
    const gate = new SlowDestinationGate();
    for (const id of ['a', 'b', 'c']) gate.report(id, 9_000, 0);
    const taken = [gate.enter('a', 1, 'uno'), gate.enter('b', 1, 'uno')];
    expect(taken.every(Boolean)).toBe(true);
    expect(gate.enter('c', 1, 'uno')).toBeNull();
    expect(gate.enter('sano', 1, 'uno')).not.toBeNull();
    taken[0]!();
    expect(gate.enter('c', 1, 'uno')).not.toBeNull();
    gate.report('a', 100, 2);
    expect(gate.enter('a', 3, 'uno')).not.toBeNull();
  });

  it('entre todos los lentos dejan cuatro huecos libres', () => {
    const gate = new SlowDestinationGate();
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    for (const id of ids) gate.report(id, 9_000, 0);
    const taken = ids.map((id) => gate.enter(id, 1, `negocio-${id}`));
    expect(taken.filter(Boolean)).toHaveLength(6);
  });
});

describe('Reintentos', () => {
  it('se reparten en unas 24 horas', () => {
    const waits = Array.from({ length: WEBHOOK_MAX_ATTEMPTS - 1 }, (_, i) =>
      webhookRetryDelay(i + 1),
    );
    expect(waits[0]).toBe(60_000);
    expect([...waits].sort((a, b) => a - b)).toEqual(waits);
    const hours = waits.reduce((a, b) => a + b, 0) / 3_600_000;
    expect(hours).toBeGreaterThanOrEqual(23);
    expect(hours).toBeLessThanOrEqual(24);
  });
});
