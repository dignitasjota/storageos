import { ImpersonationGuard } from '../impersonation.guard';

import type { ExecutionContext } from '@nestjs/common';

const request = (method: string, handler: string) =>
  ({
    getType: () => 'http',
    getClass: () => ({ name: 'TelegramSettingsController' }),
    getHandler: () => ({ name: handler }),
    switchToHttp: () => ({
      getRequest: () => ({
        method,
        originalUrl: '/v1/settings/telegram',
        user: { impersonation: { readOnly: false } },
      }),
    }),
  }) as unknown as ExecutionContext;

describe('sesión de soporte y Telegram', () => {
  const guard = new ImpersonationGuard();

  it('no puede conectar un grupo ni cambiar los ajustes de Telegram', () => {
    for (const [method, handler] of [
      ['POST', 'groupLink'],
      ['PUT', 'update'],
      ['PATCH', 'groupPrefs'],
      ['DELETE', 'unlinkGroup'],
    ] as const) {
      expect(() => guard.canActivate(request(method, handler))).toThrow();
    }
  });

  it('sí puede verlos', () => {
    expect(guard.canActivate(request('GET', 'get'))).toBe(true);
  });
});
