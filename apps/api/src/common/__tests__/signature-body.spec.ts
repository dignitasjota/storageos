import { bodyParserError } from '../filters/http-exception.filter';
import { isSignatureBodyPath } from '../http/signature-body';

describe('isSignatureBodyPath', () => {
  it.each([
    '/v1/contracts/0d2b6c5e-1111-4222-8333-944444444444/sign',
    '/contracts/0d2b6c5e-1111-4222-8333-944444444444/sign',
    '/v1/public/move-in/sign/tok.en',
    '/v1/public/annexes/sign/abc',
    '/v1/public/sepa-mandates/abc/sign',
    '/v1/settings/saas-billing/sepa-mandate',
    '/settings/saas-billing/sepa-mandate?x=1',
  ])('admite el cuerpo grande en %s', (url) => {
    expect(isSignatureBodyPath('POST', url)).toBe(true);
  });

  it.each([
    ['POST', '/v1/public/move-in/sign/tok/payment'],
    ['POST', '/v1/public/move-in/sign/tok/general-terms'],
    ['POST', '/v1/customers'],
    ['POST', '/v1/settings/saas-billing/sepa-mandate/terms'],
    ['GET', '/v1/settings/saas-billing/sepa-mandate'],
    ['DELETE', '/v1/settings/saas-billing/sepa-mandate'],
  ])('deja el límite general en %s %s', (method, url) => {
    expect(isSignatureBodyPath(method, url)).toBe(false);
  });
});

describe('bodyParserError', () => {
  it('cuerpo demasiado grande → 413 con mensaje', () => {
    const r = bodyParserError({ type: 'entity.too.large', status: 413, expose: true });
    expect(r?.statusCode).toBe(413);
    expect(r?.code).toBe('payload_too_large');
    expect(r?.message).toMatch(/firma dibujada/);
  });

  it('codificación no admitida → 415', () => {
    expect(
      bodyParserError({ type: 'encoding.unsupported', status: 415, expose: true })?.statusCode,
    ).toBe(415);
  });

  it('un error cualquiera no se toca', () => {
    expect(bodyParserError(new Error('x'))).toBeNull();
    expect(bodyParserError({ type: 'x', status: 500 })).toBeNull();
  });
});
