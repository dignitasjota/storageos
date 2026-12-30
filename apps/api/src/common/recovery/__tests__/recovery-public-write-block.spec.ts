import { isRecoveryBlockedAccessRequest } from '../recovery-access-block';
import { isRecoveryBlockedPublicWrite } from '../recovery-public-write-block';
import { isRecoveryBlockedCallbackPath } from '../recovery-webhook-block';

describe('isRecoveryBlockedPublicWrite', () => {
  it.each([
    ['POST', '/v1/auth/register'],
    ['POST', '/auth/register/'],
    ['POST', '/V1/Auth/Register'],
    ['POST', '/v1/platform-contact'],
    ['POST', '/public/landing/x/contact'],
    ['POST', '/public/landing/x/promo/y/lead'],
    ['POST', '/public/landing/x/blog/y/lead'],
    ['POST', '/public/landing/x/chat'],
    ['POST', '/public/landing/x/chat/stream'],
    ['POST', '/public/landing/x/chat/feedback'],
    ['POST', '/public/widget/x/leads'],
    ['POST', '/v1/public/move-in/book/x'],
    ['POST', '/v1/public/move-in/book/x/lead/'],
    ['POST', '/v1/public/waitlist/x'],
    ['POST', '/v1/public/waitlist/interest/abc'],
    ['POST', '/v1/portal/me/messages'],
    ['POST', '/v1/PORTAL/me/ai-chat'],
    ['PATCH', '/portal/me/profile'],
    ['DELETE', '/v1/portal/me/payment-methods/1'],
    ['POST', '/v1/portal/me/doors/1/open'],
    ['POST', '/v1/portal/me/un-endpoint-nuevo'],
  ])('bloquea %s %s', (method, path) => {
    expect(isRecoveryBlockedPublicWrite(method, path)).toBe(true);
  });

  it.each([
    ['POST', '/v1/auth/login'],
    ['POST', '/v1/auth/refresh'],
    ['POST', '/v1/auth/password/forgot'],
    ['POST', '/v1/admin/auth/login'],
    ['POST', '/v1/public/move-in/sign/abc'],
    ['POST', '/v1/public/move-in/sign/abc/general-terms'],
    ['POST', '/v1/public/move-in/book/x/quote'],
    ['POST', '/public/landing/x/chat/history'],
    ['POST', '/public/landing/x/chat/updates'],
    ['POST', '/v1/public/unsubscribe/abc'],
    ['POST', '/v1/portal/login/request'],
    ['POST', '/v1/portal/login/consume'],
    ['POST', '/v1/portal/login/reset'],
    ['POST', '/v1/portal/me/logout'],
    ['POST', '/v1/portal/me/contracts/1/sign-link'],
    ['GET', '/v1/portal/me/contracts'],
    ['POST', '/v1/customers/1/portal-link'],
  ])('deja pasar %s %s', (method, path) => {
    expect(isRecoveryBlockedPublicWrite(method, path)).toBe(false);
  });

  it.each([
    '/v1/public/campaign-click/abc',
    '/v1/public/offers/abc/open',
    '/v1/public/sales/abc/open',
  ])('HEAD %s se corta igual que GET', (path) => {
    expect(isRecoveryBlockedPublicWrite('HEAD', path)).toBe(true);
    expect(isRecoveryBlockedPublicWrite('head', path)).toBe(true);
  });

  it('HEAD de una lectura del área de clientes pasa', () => {
    expect(isRecoveryBlockedPublicWrite('HEAD', '/v1/portal/me/contracts')).toBe(false);
  });

  it('webhooks y gateway no se esquivan con mayúsculas ni barra final', () => {
    expect(isRecoveryBlockedCallbackPath('/Webhooks/Stripe/')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('POST', '/V1/Gateway/events')).toBe(true);
    expect(isRecoveryBlockedAccessRequest('POST', '/v1/access/heartbeat/')).toBe(true);
  });
});
