import webpush from 'web-push';

import { PushService, type PushTarget } from '../push.service';
import { SuperAdminPushService } from '../super-admin-push.service';

const SAVED = { ...process.env };
const keys = webpush.generateVAPIDKeys();
const sub: PushTarget = {
  id: 'sub-1',
  endpoint: 'https://fcm.googleapis.com/fcm/send/recovery-test',
  p256dh: 'BOzBsOfJbyzrjWmTfLH5OSUHcU6GcaR7m8-y1Y0oVr5Xcm9bYqmhm4xX7TgEugsl-wlTh0ySKrCo3VkTh0mtRdA',
  auth: 'AAAAAAAAAAAAAAAAAAAAAA',
};

function pushService(): PushService {
  const config = {
    get: (key: string) =>
      ({
        VAPID_PUBLIC_KEY: keys.publicKey,
        VAPID_PRIVATE_KEY: keys.privateKey,
        VAPID_SUBJECT: 'mailto:info@trasteros.pro',
      })[key],
  };
  // Solo se usa `sendOne`, que no toca la base de datos.
  return new PushService({} as never, config as never, {} as never, {} as never);
}

describe('PushService.sendOne en modo recuperación', () => {
  let spy: jest.SpyInstance;
  beforeEach(() => {
    spy = jest.spyOn(webpush, 'sendNotification').mockResolvedValue({} as never);
  });
  afterEach(() => {
    spy.mockRestore();
    process.env = { ...SAVED };
  });

  it('no envía y devuelve bloqueado (no enviado)', async () => {
    process.env = { ...SAVED, RECOVERY_WORKER_MODE: 'true' };
    const result = await pushService().sendOne(sub, { title: 'Factura pagada' });
    expect(result).toBe('blocked');
    expect(spy).not.toHaveBeenCalled();
  });

  it('en modo normal envía como siempre', async () => {
    process.env = { ...SAVED, RECOVERY_WORKER_MODE: 'false' };
    const result = await pushService().sendOne(sub, { title: 'Factura pagada' });
    expect(result).toBe('sent');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('SuperAdminPushService.sendPending en modo recuperación', () => {
  afterEach(() => {
    process.env = { ...SAVED };
  });

  it('no reclama avisos (pushed_at no se marca) y no consulta la base', async () => {
    process.env = { ...SAVED, RECOVERY_WORKER_MODE: 'true' };
    const queryRaw = jest.fn();
    const instance = Object.create(SuperAdminPushService.prototype) as Record<string, unknown>;
    instance.admin = { $queryRaw: queryRaw };
    const result = await (
      SuperAdminPushService.prototype.sendPending as (this: unknown) => Promise<unknown>
    ).call(instance);
    expect(result).toEqual({ notifications: 0, sent: 0 });
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
