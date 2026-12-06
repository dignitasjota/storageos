import { describe, expect, it } from 'vitest';

import {
  platformNewsOptOutSourceLabel,
  platformUnsubscribeHeaders,
  platformUnsubscribeLinkIn,
} from './platform-news';

describe('baja de novedades y ofertas', () => {
  it('reconoce el enlace de baja de un anuncio comercial', () => {
    const html = '<a href="https://trasteros.pro/unsubscribe/u.abc_1.firma-2">Darme de baja</a>';
    expect(platformUnsubscribeLinkIn(html)).toEqual({
      kind: 'unsubscribe',
      token: 'u.abc_1.firma-2',
    });
  });

  it('reconoce el enlace del resumen de novedades', () => {
    const html = '<a href="https://trasteros.pro/baja-novedades/u.x%2Ey.z">baja</a>';
    expect(platformUnsubscribeLinkIn(html)).toEqual({ kind: 'digest', token: 'u.x%2Ey.z' });
  });

  it('un correo sin enlace de baja no es comercial', () => {
    expect(platformUnsubscribeLinkIn('<p>Factura de la suscripción</p>')).toBeNull();
  });

  it('arma la baja de un clic con la dirección del API', () => {
    expect(
      platformUnsubscribeHeaders({ kind: 'digest', token: 't1' }, 'https://api.trasteros.pro/'),
    ).toEqual({
      'List-Unsubscribe':
        '<https://api.trasteros.pro/v1/public/product-updates-digest/unsubscribe/t1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(
      platformUnsubscribeHeaders({ kind: 'unsubscribe', token: 't2' }, 'http://localhost:3001')[
        'List-Unsubscribe'
      ],
    ).toBe('<http://localhost:3001/v1/public/unsubscribe/t2>');
  });

  it('el motivo se lee en español y uno desconocido se deja tal cual', () => {
    expect(platformNewsOptOutSourceLabel('spam_complaint')).toBe(
      'Marcó un correo de TrasterOS como spam',
    );
    expect(platformNewsOptOutSourceLabel('otro')).toBe('otro');
  });
});
