import { describe, expect, it } from 'vitest';

import { cleanPageUrl, platformEventParams, shouldSendPlatformEvent } from './platform-events';

const PERSONAL = /@|%40|ana|garcia|600123123|acme/i;

describe('eventos de GA4 de la web de TrasterOS', () => {
  it('solo se mandan con «Aceptar todas» y con GA4 cargado', () => {
    expect(shouldSendPlatformEvent({ consent: 'all', hasGtag: true })).toBe(true);
    expect(shouldSendPlatformEvent({ consent: 'necessary', hasGtag: true })).toBe(false);
    expect(shouldSendPlatformEvent({ consent: null, hasGtag: true })).toBe(false);
    // Sin ID de GA4 configurado no hay gtag.
    expect(shouldSendPlatformEvent({ consent: 'all', hasGtag: false })).toBe(false);
  });

  it('generate_lead lleva el formulario y la página, nada más', () => {
    expect(platformEventParams({ name: 'generate_lead', form: 'contact' })).toEqual({
      form: 'contact',
    });
    expect(platformEventParams({ name: 'generate_lead', form: 'demo', place: 'portada' })).toEqual({
      form: 'demo',
      place: 'portada',
    });
  });

  it('sign_up lleva el método y el plan; un valor que no es un identificador se descarta', () => {
    expect(platformEventParams({ name: 'sign_up', method: 'email', plan: 'starter' })).toEqual({
      method: 'email',
      plan: 'starter',
    });
    expect(
      platformEventParams({ name: 'sign_up', method: 'email', plan: 'ana@garcia.es' }),
    ).toEqual({ method: 'email' });
    expect(
      platformEventParams({ name: 'generate_lead', form: 'demo', place: 'Ana García 600123123' }),
    ).toEqual({ form: 'demo' });
  });

  it('las claves desconocidas no pasan', () => {
    const event = { name: 'email_verified', email: 'ana@garcia.es', company: 'Acme' } as never;
    expect(platformEventParams(event)).toEqual({});
  });

  it('la página va sin enlaces secretos ni datos personales', () => {
    const params = platformEventParams(
      { name: 'email_verified' },
      {
        href: 'https://trasteros.pro/verify-email/abc.def-123',
        referrer: 'https://trasteros.pro/register?email=ana%40garcia.es&name=Ana&plan=pro',
      },
    );
    expect(params.page_location).toBe('https://trasteros.pro/verify-email/enlace');
    expect(params.page_referrer).toBe('https://trasteros.pro/register?email=x&name=x&plan=pro');
    for (const value of Object.values(params)) expect(value).not.toMatch(PERSONAL);
  });

  it('quita el nombre del inquilino del enlace del asistente', () => {
    expect(cleanPageUrl('/assistant?about=customer:1&label=Laura+Mart%C3%ADn')).toBe(
      '/assistant?about=customer:1&label=x',
    );
  });

  it('quita cualquier valor con forma de email aunque el parámetro se llame de otra forma', () => {
    expect(cleanPageUrl('/x?utm_source=a&contacto=ana@garcia.es#y')).toBe(
      '/x?utm_source=a&contacto=x#y',
    );
    expect(cleanPageUrl('/precios')).toBe('/precios');
  });
});
