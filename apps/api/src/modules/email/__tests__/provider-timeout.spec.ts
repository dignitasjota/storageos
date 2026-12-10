import { BrevoEmailProvider } from '../providers/brevo.provider';
import { ResendEmailProvider } from '../providers/resend.provider';

import type { Env } from '../../../config/env.schema';
import type { ConfigService } from '@nestjs/config';

const config = {
  get: (k: keyof Env) =>
    (
      ({
        BREVO_API_KEY: 'b',
        RESEND_API_KEY: 'r',
        EMAIL_FROM_NAME: 'T',
        EMAIL_FROM_ADDRESS: 'no-reply@x.es',
      }) as Record<string, string>
    )[k],
} as unknown as ConfigService<Env, true>;

const args = { to: 'a@x.es', subject: 's', html: 'h', text: 't' };

describe('Envío a la API del proveedor', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  function mockFetch() {
    const fn = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'x' }) });
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  }

  it.each([
    ['Brevo', new BrevoEmailProvider(config)],
    ['Resend', new ResendEmailProvider(config)],
  ])('%s tiene tiempo máximo y lo explica al pasarse', async (name, provider) => {
    const fetchMock = mockFetch();
    await provider.send(args);
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);

    fetchMock.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
    await expect(provider.send(args)).rejects.toThrow(`${name} send failed: no respondió a tiempo`);
  });

  it('Resend: el reintento del mismo correo repite la clave de idempotencia', async () => {
    const fetchMock = mockFetch();
    const resend = new ResendEmailProvider(config);
    await resend.send({ ...args, idempotencyKey: 'job-1' });
    await resend.send({ ...args, idempotencyKey: 'job-1' });
    await resend.send({ ...args, idempotencyKey: 'job-2' });
    await resend.send(args);
    const keys = fetchMock.mock.calls.map((c) => c[1].headers['Idempotency-Key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[3]).toBeUndefined();
  });
});
