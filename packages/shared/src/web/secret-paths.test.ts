import { describe, expect, it } from 'vitest';

import { redactSecretPaths } from './secret-paths';
import { normalizeWebPath } from './web-analytics';

describe('enlaces secretos fuera de la analítica', () => {
  it('quita el enlace de firma, del anexo y de las cuentas', () => {
    expect(redactSecretPaths('https://garcia.es/sign/abc.def-123?x=1')).toBe(
      'https://garcia.es/sign/enlace?x=1',
    );
    expect(redactSecretPaths('/sign/annex/tok123')).toBe('/sign/annex/enlace');
    expect(redactSecretPaths('/l/en/sign/tok')).toBe('/l/en/sign/enlace');
    expect(redactSecretPaths('/reset-password/a.b')).toBe('/reset-password/enlace');
    expect(redactSecretPaths('/verify-email/change/xyz')).toBe('/verify-email/change/enlace');
    expect(redactSecretPaths('/portal/consume?token=abc.def&x=1')).toBe(
      '/portal/consume?token=enlace&x=1',
    );
  });
  it('quita el trastero guardado y la vista previa de una landing', () => {
    expect(redactSecretPaths('https://garcia.es/reservar?hold=abc.def&facilityId=1')).toBe(
      'https://garcia.es/reservar?hold=enlace&facilityId=1',
    );
    expect(redactSecretPaths('/book/garcia?utm_source=x&hold=tok')).toBe(
      '/book/garcia?utm_source=x&hold=enlace',
    );
    expect(redactSecretPaths('/promo/verano?preview=eyJ.abc')).toBe('/promo/verano?preview=enlace');
    expect(redactSecretPaths('/s/garcia/promo/verano?PREVIEW=x#a')).toBe(
      '/s/garcia/promo/verano?PREVIEW=enlace#a',
    );
  });
  it('quita la baja de las novedades y lo que devuelve el TPV de Redsys', () => {
    expect(redactSecretPaths('https://trasteros.pro/baja-novedades/abc.def')).toBe(
      'https://trasteros.pro/baja-novedades/enlace',
    );
    expect(
      redactSecretPaths(
        '/pay/redsys/ok?t=g&m=card&Ds_SignatureVersion=HMAC&Ds_MerchantParameters=eyJ9&Ds_Signature=a%2Bb',
      ),
    ).toBe(
      '/pay/redsys/ok?t=g&m=card&Ds_SignatureVersion=enlace&Ds_MerchantParameters=enlace&Ds_Signature=enlace',
    );
  });
  it('no toca el resto de páginas', () => {
    expect(redactSecretPaths('/s/garcia/local-norte')).toBe('/s/garcia/local-norte');
    expect(redactSecretPaths('/reservar?utm_source=google')).toBe('/reservar?utm_source=google');
    expect(redactSecretPaths('/blog/signos-de-humedad')).toBe('/blog/signos-de-humedad');
    expect(redactSecretPaths('/reservar?threshold=1')).toBe('/reservar?threshold=1');
  });
  it('la analítica propia tampoco guarda el enlace', () => {
    expect(normalizeWebPath('/sign/abc123', 'garcia')).toBe('/sign/enlace');
  });
});
