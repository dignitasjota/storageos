import { isInternalWebRequest } from '../internal-request';

import type { ExecutionContext } from '@nestjs/common';

const ctx = (headers: Record<string, string>, path = '/v1/public/landing/demo') =>
  ({
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ headers, path }) }),
  }) as unknown as ExecutionContext;

describe('isInternalWebRequest', () => {
  const token = 'x'.repeat(40);

  it('reconoce el token del web', () => {
    expect(isInternalWebRequest(ctx({ 'x-internal-token': token }), token)).toBe(true);
  });

  it('rechaza un token distinto, ausente o sin configurar', () => {
    expect(isInternalWebRequest(ctx({ 'x-internal-token': 'y'.repeat(40) }), token)).toBe(false);
    expect(isInternalWebRequest(ctx({ 'x-internal-token': 'corto' }), token)).toBe(false);
    expect(isInternalWebRequest(ctx({}), token)).toBe(false);
    expect(isInternalWebRequest(ctx({ 'x-internal-token': token }), undefined)).toBe(false);
  });

  it('en las rutas de entrada el token no salta el límite', () => {
    for (const path of [
      '/v1/auth/login',
      '/v1/admin/auth/2fa/challenge',
      '/v1/auth/password/forgot',
      '/v1/portal/login/password',
      '/v1/portal/me/password',
      '/v1/invitations/token/abc',
    ]) {
      expect(isInternalWebRequest(ctx({ 'x-internal-token': token }, path), token)).toBe(false);
    }
  });
});
