import { createHmac } from 'node:crypto';

import * as outbound from '../../../../common/security/safe-http-post';
import { HttpLockProvider } from '../http-lock.provider';

describe('HttpLockProvider', () => {
  const provider = new HttpLockProvider();
  const baseArgs = {
    tenantId: 't',
    deviceId: 'dev-1',
    controlUrl: 'https://controller.example.com/open',
    controlSecret: 'super-secret-key',
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const reply = (status: number) =>
    jest.spyOn(outbound, 'safePostJson').mockResolvedValue({ status, text: '' });

  it('sin controlUrl → dispatched false (no envía nada)', async () => {
    const post = jest.spyOn(outbound, 'safePostJson');
    const res = await provider.open({ tenantId: 't', deviceId: 'd' });
    expect(res.dispatched).toBe(false);
    expect(res.message).toBe('device_sin_control_url');
    expect(post).not.toHaveBeenCalled();
  });

  it('POST firmado con HMAC válido y dispatched true en 2xx', async () => {
    const post = reply(204);

    const res = await provider.open(baseArgs);
    expect(res.dispatched).toBe(true);
    const sent = post.mock.calls[0]![0];
    expect(sent.url).toBe(baseArgs.controlUrl);
    expect(sent.statusOnly).toBe(true);

    const sig = sent.headers['x-storageos-signature'] ?? '';
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);

    // La firma debe verificar contra HMAC(secret, "<ts>.<body>").
    const ts = sig.match(/t=(\d+),/)![1];
    const v1 = sig.match(/v1=([0-9a-f]{64})/)![1];
    const expected = createHmac('sha256', baseArgs.controlSecret)
      .update(`${ts}.${sent.body}`)
      .digest('hex');
    expect(v1).toBe(expected);
    expect(JSON.parse(sent.body)).toMatchObject({ command: 'open', deviceId: 'dev-1' });
  });

  it('respuesta no-2xx → dispatched false con http_<status>', async () => {
    reply(503);
    const res = await provider.open(baseArgs);
    expect(res.dispatched).toBe(false);
    expect(res.message).toBe('http_503');
  });

  it('no sigue redirecciones (anti-SSRF): 302 → dispatched false', async () => {
    reply(302);
    const res = await provider.open(baseArgs);
    expect(res).toEqual({ dispatched: false, message: 'redirect_not_allowed' });
  });

  it('un destino de la red interna no llega a conectar', async () => {
    const res = await provider.open({ ...baseArgs, controlUrl: 'http://127.0.0.1:9/abrir' });
    expect(res).toEqual({ dispatched: false, message: 'control_url_unsafe' });
    await expect(provider.ping({ ...baseArgs, controlUrl: 'http://10.0.0.2/' })).resolves.toEqual({
      supported: true,
      online: false,
    });
  });

  it('error de red → dispatched false sin lanzar', async () => {
    jest.spyOn(outbound, 'safePostJson').mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await provider.open(baseArgs);
    expect(res.dispatched).toBe(false);
    expect(res.message).toBe('http_error');
  });
});
