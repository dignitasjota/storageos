import { describe, expect, it } from 'vitest';

import {
  buildGtmContainer,
  gtmAllowedOnHost,
  gtmEvent,
  UpdateWebAnalyticsSchema,
  withEcommerceSetting,
} from './tag-manager';
import { tenantEventPayload, tenantItem } from './tenant-ecommerce';

describe('ajustes', () => {
  it('valida y normaliza los identificadores; vacío los quita', () => {
    expect(
      UpdateWebAnalyticsSchema.parse({ gtmContainerId: ' gtm-ab12cd3 ', googleAdsId: '' }),
    ).toEqual({ gtmContainerId: 'GTM-AB12CD3', googleAdsId: '' });
    for (const bad of [
      { gtmContainerId: 'G-ABCDE' },
      { gtmContainerId: "GTM-AB';alert(1)" },
      { googleAdsId: 'AW-abc' },
      { googleAnalyticsId: 'UA-1234-1' },
    ]) {
      expect(UpdateWebAnalyticsSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('gtmAllowedOnHost', () => {
  it('solo en el dominio propio, con o sin www', () => {
    expect(gtmAllowedOnHost('www.guardalobox.es', 'guardalobox.es')).toBe(true);
    expect(gtmAllowedOnHost('guardalobox.es', 'www.guardalobox.es')).toBe(true);
    expect(gtmAllowedOnHost('trasteros.pro', 'guardalobox.es')).toBe(false);
    expect(gtmAllowedOnHost('guardalo.trasteros.pro', 'guardalobox.es')).toBe(false);
    expect(gtmAllowedOnHost('trasteros.pro', null)).toBe(false);
  });
});

const item = tenantItem({ unitTypeId: 'abc', name: 'Mediano', areaM2: 6, price: 50 });

describe('gtmEvent', () => {
  it('pone los artículos en ecommerce y vacía los parámetros del evento anterior', () => {
    const push = gtmEvent(
      'view_item',
      tenantEventPayload('view_item', { value: 50, currency: 'EUR', facility_id: 'mislata' }, [
        item,
      ]),
      'G-AAAA1',
    );
    expect(push).toMatchObject({
      event: 'view_item',
      ga4_measurement_id: 'G-AAAA1',
      facility_id: 'mislata',
      ecommerce: { value: 50, currency: 'EUR', items: [item] },
    });
    expect('contact_method' in push && push.contact_method === undefined).toBe(true);
  });

  it('sin GA4 por el contenedor no lleva el ID', () => {
    const push = gtmEvent('click_phone', { contact_method: 'phone' }, null);
    expect(push.ga4_measurement_id).toBeUndefined();
    expect(push.ecommerce).toBeUndefined();
  });
});

describe('withEcommerceSetting', () => {
  it('apagado: ni compras ni importes, pero sí los pasos de la reserva', () => {
    expect(withEcommerceSetting('purchase', { value: 1 }, false)).toBeNull();
    expect(
      withEcommerceSetting(
        'reservation_completed',
        { value: 50, currency: 'EUR', items: [item], facility_id: 'x', monthly_rental_price: 50 },
        false,
      ),
    ).toEqual({ facility_id: 'x' });
    expect(withEcommerceSetting('purchase', { value: 1 }, true)).toEqual({ value: 1 });
  });
});

describe('buildGtmContainer', () => {
  const json = JSON.stringify(buildGtmContainer());
  const version = (
    buildGtmContainer() as {
      containerVersion: Record<'tag' | 'trigger' | 'variable', Record<string, unknown>[]>;
    }
  ).containerVersion;

  it('no lleva identificadores de nadie', () => {
    expect(json).not.toMatch(/G-[A-Z0-9]{6,}|AW-\d|GTM-(?!X{7})/);
  });

  it('cada variable que se usa existe y cada etiqueta exige la analítica', () => {
    const names = new Set([...version.variable.map((v) => v.name as string), 'Event', '_event']);
    for (const [, used] of json.matchAll(/\{\{([^}]+)\}\}/g)) expect(names).toContain(used);
    expect(names.size).toBe(version.variable.length + 2);
    const triggers = version.trigger.map((t) => t.triggerId);
    for (const tag of version.tag) {
      expect(triggers).toContain((tag.firingTriggerId as string[])[0]);
      expect(tag.consentSettings).toMatchObject({ consentStatus: 'NEEDED' });
    }
  });

  it('no manda la compra ni la devolución: salen del servidor', () => {
    const events = JSON.stringify(version.trigger[1]);
    expect(events).toContain('generate_lead');
    expect(events).toContain('view_item_list');
    expect(events).not.toMatch(/purchase|refund|contract_signed/);
  });
});
