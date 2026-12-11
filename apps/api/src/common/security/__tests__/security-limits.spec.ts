import { SecurityEventsService } from '../../../modules/security-events/security-events.service';
import {
  resolveThrottledEvent,
  SecurityThrottlerGuard,
} from '../../guards/security-throttler.guard';
import { normalizeIp } from '../normalize-ip';
import { OncePerWindow } from '../once-per-window';

import type { PrismaAdminService } from '../../../modules/database/prisma-admin.service';
import type { ExecutionContext } from '@nestjs/common';

describe('normalizeIp', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['2001:0DB8:0000:0000:0000:0000:0000:0001', '2001:db8::1'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['fe80::1%eth0', 'fe80::1'],
    ['no-es-ip', 'no-es-ip'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });
});

describe('OncePerWindow', () => {
  it('deja pasar una vez por ventana y cuenta lo omitido', () => {
    let now = 0;
    const once = new OncePerWindow(1000, 10, () => now);
    expect(once.take('a')).toEqual({ skipped: 0 });
    expect(once.take('a')).toBeNull();
    expect(once.take('a')).toBeNull();
    expect(once.take('b')).toEqual({ skipped: 0 });
    now = 1001;
    expect(once.take('a')).toEqual({ skipped: 2 });
  });

  it('no crece más allá del tope de claves', () => {
    const once = new OncePerWindow(1000, 2, () => 0);
    once.take('a');
    once.take('b');
    once.take('c');
    // «a» se ha desalojado: vuelve a pasar.
    expect(once.take('a')).toEqual({ skipped: 0 });
  });
});

describe('lo que deja el límite de peticiones', () => {
  it.each([
    ['/v1/auth/login', 'login_failed_throttled'],
    ['/v1/portal/login/password', 'login_failed_throttled'],
    ['/v1/auth/2fa/challenge', 'login_failed_throttled'],
    ['/v1/auth/refresh', 'login_failed_throttled'],
    ['/v1/auth/register', 'register_throttled'],
    ['/v1/auth/forgot-tenant', 'password_reset_throttled'],
    ['/v1/auth/resend-verification', 'password_reset_throttled'],
  ])('%s → %s', (path, eventType) => {
    expect(resolveThrottledEvent(path)?.eventType).toBe(eventType);
  });

  it('una ruta cualquiera no deja nada', () => {
    expect(resolveThrottledEvent('/v1/customers')).toBeNull();
  });

  it('mil peticiones frenadas escriben una sola fila, sin el email inventado', async () => {
    const create = jest.fn().mockResolvedValue(undefined);
    const events = new SecurityEventsService({
      securityEvent: { create },
    } as unknown as PrismaAdminService);
    const guard = new SecurityThrottlerGuard([] as never, {} as never, {} as never, events);
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({
          route: { path: '/v1/auth/login' },
          ip: '203.0.113.9',
          headers: {},
          body: { email: 'x'.repeat(50_000), tenantSlug: 'demo' },
        }),
        getResponse: () => ({}),
      }),
    } as unknown as ExecutionContext;
    const throttle = (
      guard as unknown as {
        throwThrottlingException: (c: ExecutionContext, d: unknown) => Promise<void>;
      }
    ).throwThrottlingException.bind(guard);
    // La excepción del padre es lo esperado; aquí importa lo que se escribe.
    for (let i = 0; i < 1000; i++) await throttle(context, {}).catch(() => undefined);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].data).toMatchObject({
      emailAttempted: null,
      tenantSlugAttempted: 'demo',
    });
  });
});
