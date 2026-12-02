import { describe, expect, it } from 'vitest';

import {
  gaCookieDomains,
  gaCookieNames,
  measurementNeedsFullLoad,
  safeEventLabel,
  staffCookieDomain,
  swapLocaleSuffix,
  tenantAvailabilityParams,
  tenantContactEvent,
  tenantEventParams,
  tenantPaymentContext,
  tenantPaymentMethod,
  tenantSizeParams,
  urlHasSecret,
} from './tenant-events';

describe('eventos de GA4 de la web del negocio', () => {
  it('teléfono y WhatsApp mandan el mismo evento venga de donde venga', () => {
    expect(tenantContactEvent('tel:+34600000000')).toEqual({
      name: 'phone_click',
      params: { contact_method: 'phone' },
    });
    expect(tenantContactEvent('https://wa.me/34600000000?text=Hola')).toEqual({
      name: 'whatsapp_click',
      params: { contact_method: 'whatsapp' },
    });
    expect(tenantContactEvent('https://api.whatsapp.com/send?phone=34600')?.name).toBe(
      'whatsapp_click',
    );
    // El número no va en los parámetros.
    expect(JSON.stringify(tenantContactEvent('tel:600111222'))).not.toContain('600111222');
  });

  it('el resto de enlaces no son de contacto', () => {
    expect(tenantContactEvent('mailto:hola@garcia.es')).toBeNull();
    expect(tenantContactEvent('https://maps.google.com/?q=1,2')).toBeNull();
    expect(tenantContactEvent('/reservar')).toBeNull();
  });

  it('forma de pago de la vuelta de Redsys', () => {
    expect(tenantPaymentMethod('bizum')).toBe('bizum');
    expect(tenantPaymentMethod('card')).toBe('card');
    expect(tenantPaymentMethod(null)).toBe('redsys');
    expect(tenantPaymentMethod('<script>')).toBe('redsys');
  });

  it('el tamaño va con su nombre y sin datos personales', () => {
    expect(tenantSizeParams({ name: '  Mediano  (5 m²) ' })).toEqual({
      unit_size: 'Mediano (5 m²)',
    });
    expect(tenantSizeParams({ name: null })).toEqual({});
    expect(tenantSizeParams(undefined)).toEqual({});
  });

  it('fuera emails, teléfonos y textos largos', () => {
    expect(safeEventLabel('ana@garcia.es')).toBeUndefined();
    expect(safeEventLabel('ana%40garcia.es')).toBeUndefined();
    expect(safeEventLabel('Llámame al 600 111 222')).toBeUndefined();
    expect(safeEventLabel('12345678Z')).toBeUndefined();
    expect(safeEventLabel('Trastero 2x3 de 6 m²')).toBe('Trastero 2x3 de 6 m²');
    expect(safeEventLabel('x'.repeat(150))).toHaveLength(100);
  });

  it('las medidas y los nombres de landing sí pasan; documentos y cuentas no', () => {
    expect(safeEventLabel('4.00 - 5.00 m²')).toBe('4.00 - 5.00 m²');
    expect(safeEventLabel('Trastero 2.5 - 3.75 m2')).toBe('Trastero 2.5 - 3.75 m2');
    expect(safeEventLabel('XL 10-15-20 m2')).toBe('XL 10-15-20 m2');
    expect(safeEventLabel('black-friday-2026-11')).toBe('black-friday-2026-11');
    expect(safeEventLabel('+34 600111222')).toBeUndefined();
    expect(safeEventLabel('X1234567L')).toBeUndefined();
    expect(safeEventLabel('mi dni 1234567-Z')).toBeUndefined();
    expect(safeEventLabel('ES91 2100 0418 4502 0005 1332')).toBeUndefined();
  });

  it('solo el primer pago de una contratación es una venta', () => {
    expect(tenantPaymentContext('booking')).toBe('booking');
    expect(tenantPaymentContext('invoice')).toBe('invoice');
    expect(tenantPaymentContext(null)).toBe('invoice');
    expect(tenantPaymentContext('BOOKING')).toBe('invoice');
  });

  it('carga completa al salir de una página con secreto o entrar en una privada', () => {
    expect(urlHasSecret('https://g.es/sign/abc')).toBe(true);
    expect(urlHasSecret('https://g.es/pay/redsys/ok?t=g&Ds_Signature=x')).toBe(true);
    expect(urlHasSecret('https://g.es/reservar?utm_source=google')).toBe(false);
    expect(measurementNeedsFullLoad('https://g.es/sign/abc', 'https://g.es/precios')).toBe(true);
    expect(measurementNeedsFullLoad('https://g.es/', 'https://g.es/sign/abc/l/en')).toBe(true);
    expect(measurementNeedsFullLoad('https://g.es/', 'https://g.es/portal/login')).toBe(true);
    expect(measurementNeedsFullLoad('https://trasteros.pro/login', '/dashboard')).toBe(true);
    expect(measurementNeedsFullLoad('https://trasteros.pro/', '/login')).toBe(false);
    expect(measurementNeedsFullLoad('https://trasteros.pro/', '/admin/login')).toBe(true);
    expect(measurementNeedsFullLoad('https://trasteros.pro/', '/administradores')).toBe(false);
    expect(measurementNeedsFullLoad('https://g.es/', 'https://g.es/l/en/precios')).toBe(false);
    expect(measurementNeedsFullLoad('https://g.es/', '/blog/signos-de-humedad')).toBe(false);
  });

  it('cambia el idioma al final de la ruta', () => {
    expect(swapLocaleSuffix('/sign/tok', 'en')).toBe('/sign/tok/l/en');
    expect(swapLocaleSuffix('/sign/tok/l/en', 'es')).toBe('/sign/tok');
    expect(swapLocaleSuffix('/reservar/mislata', 'en')).toBe('/reservar/mislata/l/en');
    expect(swapLocaleSuffix('/book/garcia/l/en/', 'es')).toBe('/book/garcia');
    expect(swapLocaleSuffix('/reservar/l/en', 'en')).toBe('/reservar/l/en');
  });

  it('cookies de GA4 y sus dominios', () => {
    expect(gaCookieNames('G-ABC123')).toEqual(['_ga', '_ga_ABC123']);
    expect(gaCookieDomains('garcia.trasteros.pro')).toEqual([
      'garcia.trasteros.pro',
      'trasteros.pro',
    ]);
    expect(gaCookieDomains('localhost')).toEqual([]);
    expect(gaCookieDomains('127.0.0.1')).toEqual([]);
  });

  it('la marca del equipo vale en la plataforma y sus subdominios', () => {
    expect(staffCookieDomain('trasteros.pro', 'trasteros.pro')).toBe('.trasteros.pro');
    expect(staffCookieDomain('garcia.trasteros.pro', 'trasteros.pro')).toBe('.trasteros.pro');
    expect(staffCookieDomain('guardalobox.es', 'trasteros.pro')).toBeNull();
    expect(staffCookieDomain('localhost', 'localhost:3000')).toBeNull();
  });

  it('limpia los parámetros', () => {
    expect(
      tenantEventParams({
        unit_size: 'Grande',
        email: 'a@b.es',
        'Bad Key': 'x',
        count: 3,
        nan: Number.NaN,
        ok: true,
        empty: null,
      }),
    ).toEqual({ unit_size: 'Grande', count: 3, ok: true });
  });

  it('disponibilidad vista: locales, tamaños y libres', () => {
    expect(
      tenantAvailabilityParams([
        { unitTypes: [{ available: 2 }, { available: 0 }] },
        { unitTypes: [{ available: 1 }] },
      ]),
    ).toEqual({ facility_count: 2, size_count: 3, sizes_available: 2 });
  });
});
