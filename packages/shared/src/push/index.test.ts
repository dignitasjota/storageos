import { describe, expect, it } from 'vitest';

import { isAllowedPushEndpoint, PushSubscribeSchema } from './index';

describe('dirección de un aviso push', () => {
  it('admite los servicios de los navegadores', () => {
    for (const url of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://web.push.apple.com/QOx',
      'https://updates.push.services.mozilla.com/wpush/v2/x',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ]) {
      expect(isAllowedPushEndpoint(url)).toBe(true);
    }
  });

  it('rechaza cualquier otra', () => {
    for (const url of [
      'https://interno.local/x',
      'https://169.254.169.254/latest',
      'http://fcm.googleapis.com/x',
      'https://googleapis.com.atacante.es/x',
      'https://fcm.googleapis.com@atacante.es/x',
      'https://fcm.googleapis.com:8080/x',
    ]) {
      expect(isAllowedPushEndpoint(url)).toBe(false);
    }
    expect(
      PushSubscribeSchema.safeParse({
        endpoint: 'https://atacante.es/x',
        keys: { p256dh: 'a', auth: 'b' },
      }).success,
    ).toBe(false);
  });
});
