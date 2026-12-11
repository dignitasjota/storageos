import { redactForSupport } from '../../impersonation/redact-for-support';
import { ImpersonationGuard } from '../impersonation.guard';

import type { ExecutionContext } from '@nestjs/common';

const request = (
  method: string,
  originalUrl: string,
  impersonation: { readOnly: boolean; demo?: boolean },
) =>
  ({
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({ method, originalUrl, user: { impersonation } }),
    }),
  }) as unknown as ExecutionContext;

describe('límites de la sesión de soporte', () => {
  const guard = new ImpersonationGuard();
  const rw = { readOnly: false };

  it('no distingue mayúsculas ni la barra final', () => {
    for (const path of [
      '/v1/Invitations',
      '/V1/INVITATIONS/',
      '/v1/settings/Api-keys?x=1',
      '/v1/settings/saas-billing/Offers/abc/Accept',
      '/v1/Access/Devices/abc/OPEN/',
    ]) {
      expect(() => guard.canActivate(request('POST', path, rw))).toThrow();
    }
  });

  it('la demo con cambios enseña accesos, pero no crea usuarios ni paga', () => {
    const demo = { readOnly: false, demo: true };
    expect(guard.canActivate(request('POST', '/v1/access/devices/abc/open', demo))).toBe(true);
    expect(
      guard.canActivate(request('GET', '/v1/dashboard/today/desk/customers/a/access', demo)),
    ).toBe(true);
    expect(() => guard.canActivate(request('POST', '/v1/invitations', demo))).toThrow();
    expect(() =>
      guard.canActivate(request('POST', '/v1/settings/saas-billing/coupon', demo)),
    ).toThrow();
  });

  it('lo demás sigue abierto con cambios', () => {
    for (const [method, path] of [
      ['POST', '/v1/customers'],
      ['POST', '/v1/access/credentials/abc/suspend'],
      ['POST', '/v1/access/devices/abc/close'],
      ['GET', '/v1/access/credentials'],
      ['POST', '/v1/invoices/abc/send'],
    ] as const) {
      expect(guard.canActivate(request(method, path, rw))).toBe(true);
    }
  });

  it('quita tarjetas, claves y enlaces secretos, también dentro de un texto', () => {
    const token = '0198a1b2-1111-7222-8333-444455556666.abcdefghijklmnop';
    const out = redactForSupport({
      rfidUid: 'AABBCC',
      secretPreview: null,
      icsUrl: 'https://api/v1/public/reminders-calendar/abc',
      at: new Date(0),
      messages: [
        { body: `Firma aquí: https://x.example/sign/${token} y listo` },
        { body: `Entra: https://x.example/portal/consume?token=${token}` },
        { body: 'Mira /sign/annex en la ayuda' },
      ],
    }) as { messages: { body: string }[]; rfidUid: string; secretPreview: null; icsUrl: null };
    expect(out.rfidUid).toBe('••••');
    expect(out.secretPreview).toBeNull();
    expect(out.icsUrl).toBeNull();
    expect(out.messages.map((m) => m.body)).toEqual([
      'Firma aquí: https://x.example/sign/enlace y listo',
      'Entra: https://x.example/portal/consume?token=enlace',
      'Mira /sign/annex en la ayuda',
    ]);
  });
});
