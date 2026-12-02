import { describeWildcardStatus } from '../admin-subdomains.service';

describe('describeWildcardStatus (prueba del comodín)', () => {
  it('el 404 neutral de nuestra web con noindex: el comodín funciona', () => {
    expect(describeWildcardStatus(404, 'noindex, nofollow')).toMatchObject({
      ok: true,
      status: 404,
    });
    expect(describeWildcardStatus(404, 'NOINDEX')).toMatchObject({ ok: true });
  });

  it('un 404 sin la cabecera no es nuestra web', () => {
    expect(describeWildcardStatus(404, null)).toMatchObject({ ok: false, status: 404 });
  });

  it('una página que responde 200 (p. ej. la de bienvenida del proxy) no vale', () => {
    expect(describeWildcardStatus(200, null).ok).toBe(false);
  });

  it('redirecciones y errores del servidor no valen', () => {
    expect(describeWildcardStatus(308, 'noindex').ok).toBe(false);
    expect(describeWildcardStatus(502, 'noindex').ok).toBe(false);
  });
});
