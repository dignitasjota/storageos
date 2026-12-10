import { ImpersonationGuard } from '../impersonation.guard';

import type { ExecutionContext } from '@nestjs/common';

const request = (method: string, originalUrl: string) =>
  ({
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({ method, originalUrl, user: { impersonation: { readOnly: false } } }),
    }),
  }) as unknown as ExecutionContext;

describe('sesión de soporte y Telegram', () => {
  const guard = new ImpersonationGuard();

  it('no puede conectar un grupo ni cambiar los ajustes de Telegram', () => {
    for (const [method, path] of [
      ['POST', '/v1/settings/telegram/group-link'],
      ['PUT', '/v1/settings/telegram'],
      ['DELETE', '/v1/settings/telegram/group'],
    ] as const) {
      expect(() => guard.canActivate(request(method, path))).toThrow();
    }
  });

  it('sí puede verlos', () => {
    expect(guard.canActivate(request('GET', '/v1/settings/telegram'))).toBe(true);
  });
});
