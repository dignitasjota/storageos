import {
  isRecoveryBlockedCallbackPath,
  recoveryWebhookBlockGuard,
  RECOVERY_WEBHOOK_RETRY_AFTER_SECONDS,
} from '../recovery-webhook-block';

type FakeRes = {
  statusCode?: number;
  headers: Record<string, string>;
  body?: unknown;
  setHeader: (k: string, v: string) => void;
  status: (code: number) => FakeRes;
  json: (body: unknown) => FakeRes;
};

function fakeRes(): FakeRes {
  const res: FakeRes = {
    headers: {},
    setHeader(k, v) {
      res.headers[k] = v;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(body) {
      res.body = body;
      return res;
    },
  };
  return res;
}

const RECOVERY = {
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'billing',
} as NodeJS.ProcessEnv;

describe('recoveryWebhookBlockGuard', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_READ_ONLY;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  const blockedPaths = [
    '/webhooks/stripe',
    '/webhooks/stripe-connect',
    '/webhooks/gocardless/0b5e3f7a-1111-4222-8333-444455556666',
    '/webhooks/redsys',
    '/webhooks/redsys/platform',
    '/v1/webhooks/stripe',
  ];

  it.each(blockedPaths)('responde 503 sin llamar al siguiente en %s', (path) => {
    process.env = { ...process.env, ...RECOVERY, RECOVERY_READ_ONLY: 'false' };
    const next = jest.fn();
    const res = fakeRes();
    recoveryWebhookBlockGuard({ method: 'POST', path }, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe(String(RECOVERY_WEBHOOK_RETRY_AFTER_SECONDS));
    expect(res.body).toMatchObject({ statusCode: 503, code: 'recovery_webhooks_blocked' });
  });

  it('bloquea también con RECOVERY_READ_ONLY=true (independiente de él)', () => {
    process.env = { ...process.env, ...RECOVERY, RECOVERY_READ_ONLY: 'true' };
    const next = jest.fn();
    const res = fakeRes();
    recoveryWebhookBlockGuard({ method: 'POST', path: '/webhooks/stripe' }, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ code: 'recovery_webhooks_blocked' });
  });

  it('bloquea también los métodos GET de estas rutas', () => {
    process.env = { ...process.env, ...RECOVERY };
    const next = jest.fn();
    const res = fakeRes();
    recoveryWebhookBlockGuard({ method: 'GET', path: '/webhooks/redsys' }, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
  });

  it('deja pasar el resto de rutas en recuperación (correo, WhatsApp, salud)', () => {
    process.env = { ...process.env, ...RECOVERY };
    for (const path of [
      '/webhooks/whatsapp',
      '/webhooks/email-events/brevo',
      '/health/ready',
      '/v1/invoices',
    ]) {
      const next = jest.fn();
      recoveryWebhookBlockGuard({ method: 'POST', path }, fakeRes() as never, next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('modo normal (RECOVERY_WORKER_MODE=false): no bloquea ningún webhook', () => {
    process.env = { ...process.env, RECOVERY_WORKER_MODE: 'false' };
    for (const path of blockedPaths) {
      const next = jest.fn();
      recoveryWebhookBlockGuard({ method: 'POST', path }, fakeRes() as never, next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('no confunde rutas parecidas', () => {
    expect(isRecoveryBlockedCallbackPath('/webhooks/stripe-otro')).toBe(false);
    expect(isRecoveryBlockedCallbackPath('/webhooks/stripeX')).toBe(false);
    expect(isRecoveryBlockedCallbackPath('/settings/redsys')).toBe(false);
    expect(isRecoveryBlockedCallbackPath('/webhooks/redsys')).toBe(true);
  });
});
