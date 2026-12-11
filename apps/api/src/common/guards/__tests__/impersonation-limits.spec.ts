import { redactForSupport } from '../../impersonation/redact-for-support';
import { ImpersonationGuard } from '../impersonation.guard';

import type { ExecutionContext } from '@nestjs/common';

/** Petición de una sesión de soporte a `Controlador.método`. */
const request = (
  method: string,
  route: string,
  impersonation: { readOnly: boolean; demo?: boolean },
  extra: { url?: string; body?: unknown } = {},
) => {
  const [controller, handler] = route.split('.');
  return {
    getType: () => 'http',
    getClass: () => ({ name: controller }),
    getHandler: () => ({ name: handler }),
    switchToHttp: () => ({
      getRequest: () => ({
        method,
        originalUrl: extra.url ?? '/v1/x',
        body: extra.body,
        user: { impersonation },
      }),
    }),
  } as unknown as ExecutionContext;
};

describe('límites de la sesión de soporte', () => {
  const guard = new ImpersonationGuard();
  const rw = { readOnly: false };
  const ro = { readOnly: true };
  const demo = { readOnly: false, demo: true };

  it('con cambios se puede lo permitido', () => {
    for (const route of [
      'CustomersController.create',
      'AccessCredentialsController.suspend',
      'AccessDevicesController.close',
      'InvoiceToolsController.send',
      'BillingSaasController.updateBillingDetails',
    ]) {
      expect(guard.canActivate(request('POST', route, rw))).toBe(true);
    }
  });

  it('nunca se crean usuarios ni claves, ni se paga, tampoco en la demo', () => {
    for (const route of [
      'InvitationsController.create',
      'IntegrationsController.createApiKey',
      'BillingSaasController.applyCoupon',
      'TenantQuoteOffersController.accept',
      'PlatformLegalPendingController.accept',
      'TelegramSettingsController.groupLink',
      'UnitCessionsController.rotate',
    ]) {
      for (const session of [rw, ro, demo]) {
        expect(() => guard.canActivate(request('POST', route, session))).toThrow();
      }
    }
  });

  it('la demo con cambios enseña accesos y el asistente; una cuenta real no', () => {
    for (const route of ['AccessDevicesController.open', 'AiController.chat']) {
      expect(guard.canActivate(request('POST', route, demo))).toBe(true);
      expect(() => guard.canActivate(request('POST', route, rw))).toThrow();
    }
    const read = { url: '/v1/Dashboard/today/desk/customers/a/ACCESS/' };
    expect(guard.canActivate(request('GET', 'DashboardController.deskAccess', demo, read))).toBe(
      true,
    );
    for (const session of [rw, ro]) {
      expect(() =>
        guard.canActivate(request('GET', 'DashboardController.deskAccess', session, read)),
      ).toThrow();
    }
  });

  it('ampliar el plazo solo vale sin avisar al inquilino', () => {
    const route = 'ContractSignaturesController.extendPaymentDeadline';
    expect(guard.canActivate(request('POST', route, rw, { body: { notifyCustomer: false } }))).toBe(
      true,
    );
    expect(() => guard.canActivate(request('POST', route, rw, { body: {} }))).toThrow();
  });

  it('una ruta sin clasificar no se puede, tampoco en la demo', () => {
    for (const session of [rw, ro, demo]) {
      expect(() =>
        guard.canActivate(request('POST', 'CustomersController.nuevaRuta', session)),
      ).toThrow();
    }
  });

  it('en solo lectura no se cambia nada, salvo lo que no hace nada y salir', () => {
    expect(() => guard.canActivate(request('POST', 'CustomersController.create', ro))).toThrow();
    for (const route of ['ImpersonationExitController.end', 'ProductUpdatesController.seen']) {
      expect(guard.canActivate(request('POST', route, ro))).toBe(true);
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
