import { describe, expect, it } from 'vitest';

import {
  Ga4ApiSecretSchema,
  Ga4ClientContextSchema,
  ga4MpBody,
  ga4MpUrl,
  ga4PaymentCompletedParams,
  parseGaClientId,
  parseGaSessionId,
  readGa4ClientContext,
  serverPaymentMethod,
} from './ga4-measurement';

describe('parseGaClientId', () => {
  it('saca el client_id de la cookie _ga', () => {
    expect(parseGaClientId('GA1.1.123456789.1700000000')).toBe('123456789.1700000000');
    expect(parseGaClientId('GA1.2.987.654')).toBe('987.654');
  });

  it('descarta lo que no tiene forma de cookie de GA4', () => {
    expect(parseGaClientId(null)).toBeNull();
    expect(parseGaClientId('')).toBeNull();
    expect(parseGaClientId('GA1.1.abc.def')).toBeNull();
    expect(parseGaClientId('123.456')).toBeNull();
    expect(parseGaClientId('GA1.1.1.2.3')).toBeNull();
  });
});

describe('parseGaSessionId', () => {
  it('lee el formato antiguo y el nuevo', () => {
    expect(parseGaSessionId('GS1.1.1700000000.3.1.1700000100.0.0.0')).toBe('1700000000');
    expect(parseGaSessionId('GS2.1.s1700000000$o3$g1$t1700000100$j60$l0$h0')).toBe('1700000000');
    expect(parseGaSessionId('GS2.1.s1700000000')).toBe('1700000000');
  });

  it('null con otra cosa', () => {
    expect(parseGaSessionId('nada')).toBeNull();
    expect(parseGaSessionId(undefined)).toBeNull();
  });
});

describe('readGa4ClientContext', () => {
  const cookies =
    'storageos_notrack=off; _ga=GA1.1.111.222; _ga_ABC123=GS2.1.s1700000000$o1$g0$t1700000000; x=1';

  it('client_id y sesión del flujo del ID de medición', () => {
    expect(readGa4ClientContext(cookies, 'G-ABC123')).toEqual({
      clientId: '111.222',
      sessionId: '1700000000',
    });
  });

  it('sin el ID de medición, o de otro flujo, solo el client_id', () => {
    expect(readGa4ClientContext(cookies)).toEqual({ clientId: '111.222' });
    expect(readGa4ClientContext(cookies, 'G-OTRO')).toEqual({ clientId: '111.222' });
  });

  it('sin cookie _ga (GA4 no se cargó), null', () => {
    expect(readGa4ClientContext('a=1; _ga_ABC123=GS1.1.1.1', 'G-ABC123')).toBeNull();
  });

  it('el resultado pasa el esquema del API', () => {
    expect(
      Ga4ClientContextSchema.safeParse(readGa4ClientContext(cookies, 'G-ABC123')).success,
    ).toBe(true);
    expect(Ga4ClientContextSchema.safeParse({ clientId: 'a@b.es' }).success).toBe(false);
  });
});

describe('payment_completed del servidor', () => {
  it('forma de pago conocida o «other»', () => {
    expect(serverPaymentMethod('card')).toBe('card');
    expect(serverPaymentMethod('sepa_debit')).toBe('sepa_debit');
    expect(serverPaymentMethod('credit_note')).toBe('other');
    expect(serverPaymentMethod(null)).toBe('none');
  });

  it('transaction_id, forma de pago y tamaño, sin datos personales', () => {
    expect(
      ga4PaymentCompletedParams({
        transactionId: '0190a1b2-0000-7000-8000-123456789012',
        method: 'bizum',
        provider: 'redsys',
        unitSize: 'Mediano 4 m²',
      }),
    ).toEqual({
      transaction_id: '0190a1b2-0000-7000-8000-123456789012',
      payment_method: 'bizum',
      payment_provider: 'redsys',
      unit_size: 'Mediano 4 m²',
    });
    // Un nombre de tamaño con un teléfono no se manda.
    expect(
      ga4PaymentCompletedParams({
        transactionId: 'c1',
        method: 'card',
        provider: 'stripe',
        unitSize: 'Llamar 600111222',
      }),
    ).not.toHaveProperty('unit_size');
  });

  it('cuerpo del Measurement Protocol con la sesión y tiempo de actividad', () => {
    expect(
      ga4MpBody({
        clientId: '1.2',
        sessionId: '1700000000',
        event: { name: 'payment_completed', params: { transaction_id: 'c1' } },
      }),
    ).toEqual({
      client_id: '1.2',
      events: [
        {
          name: 'payment_completed',
          params: { transaction_id: 'c1', engagement_time_msec: 1, session_id: '1700000000' },
        },
      ],
    });
    expect(
      ga4MpBody({ clientId: '1.2', event: { name: 'sign_up', params: {} } }).events[0]?.params,
    ).toEqual({ engagement_time_msec: 1 });
  });

  it('dirección con el ID de medición y la clave', () => {
    expect(ga4MpUrl('G-ABC', 's3cr3t_x')).toBe(
      'https://www.google-analytics.com/mp/collect?measurement_id=G-ABC&api_secret=s3cr3t_x',
    );
  });

  it('clave secreta: valor o vacío para quitarla', () => {
    expect(Ga4ApiSecretSchema.safeParse('Abc123_-xyzQ').success).toBe(true);
    expect(Ga4ApiSecretSchema.safeParse('').success).toBe(true);
    expect(Ga4ApiSecretSchema.safeParse('con espacios dentro').success).toBe(false);
  });
});
