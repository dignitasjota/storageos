import { describe, expect, it } from 'vitest';

import {
  safeEventLabel,
  tenantAvailabilityParams,
  tenantContactEvent,
  tenantEventParams,
  tenantPaymentMethod,
  tenantSizeParams,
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
