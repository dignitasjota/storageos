import { describe, expect, it } from 'vitest';

import {
  bookCentroFromPath,
  RESERVED_FACILITY_SLUGS,
  resolveCustomDomainRoute,
} from './custom-domain';

const SLUG = 'garcia';

describe('resolveCustomDomainRoute', () => {
  it('robots.txt y sitemap.xml propios del dominio (no con web externa)', () => {
    expect(resolveCustomDomainRoute('/robots.txt', SLUG)).toEqual({
      action: 'rewrite',
      path: '/tenant-seo/garcia/robots',
    });
    expect(resolveCustomDomainRoute('/sitemap.xml', SLUG)).toEqual({
      action: 'rewrite',
      path: '/tenant-seo/garcia/sitemap',
    });
    expect(resolveCustomDomainRoute('/robots.txt', SLUG, { externalSite: true })).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia/robots.txt',
    });
  });

  it('versión en otro idioma: /l/<idioma>, su local y su blog', () => {
    const r = (p: string) => resolveCustomDomainRoute(p, SLUG);
    expect(r('/l/en')).toEqual({ action: 'rewrite', path: '/s/garcia/l/en' });
    expect(r('/l/en/local-norte')).toEqual({
      action: 'rewrite',
      path: '/s/garcia/l/en/local-norte',
    });
    expect(r('/l/en/blog')).toEqual({ action: 'rewrite', path: '/s/garcia/l/en/blog' });
    expect(r('/l/en/blog/mudanza')).toEqual({
      action: 'rewrite',
      path: '/s/garcia/l/en/blog/mudanza',
    });
    expect(r('/l/en/a/b')).toEqual({ action: 'rewrite', path: '/s/garcia/l/en/a/b' });
  });

  it('raíz → reescribe a la landing del tenant', () => {
    expect(resolveCustomDomainRoute('/', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia',
    });
  });

  it('/promo/<nombre> → landing de promoción (también con web externa)', () => {
    expect(resolveCustomDomainRoute('/promo/verano', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/promo/verano',
    });
    expect(resolveCustomDomainRoute('/promo/verano', SLUG, { externalSite: true })).toEqual({
      action: 'rewrite',
      path: '/s/garcia/promo/verano',
    });
    expect(RESERVED_FACILITY_SLUGS.has('promo')).toBe(true);
  });

  it('la imagen para redes (/share_image) la sirve la plataforma, también con web externa', () => {
    for (const opts of [undefined, { externalSite: true }]) {
      expect(resolveCustomDomainRoute('/share_image', SLUG, opts)).toEqual({
        action: 'rewrite',
        path: '/s/garcia/share_image',
      });
    }
  });

  it('los enlaces cortos de los carteles (/g/…) los sirve la plataforma, también con web externa', () => {
    expect(resolveCustomDomainRoute('/g/abc123', SLUG)).toEqual({ action: 'next' });
    expect(resolveCustomDomainRoute('/g/abc123', SLUG, { externalSite: true })).toEqual({
      action: 'next',
    });
    expect(RESERVED_FACILITY_SLUGS.has('g')).toBe(true);
  });

  it('alias /reservar → reescribe al booking del tenant', () => {
    expect(resolveCustomDomainRoute('/reservar', SLUG)).toEqual({
      action: 'rewrite',
      path: '/book/garcia',
    });
    expect(resolveCustomDomainRoute('/reservar/paso-2', SLUG)).toEqual({
      action: 'rewrite',
      path: '/book/garcia',
    });
  });

  it('/reservar/<centro> y con idioma → booking del tenant (el centro lo lee la página)', () => {
    expect(resolveCustomDomainRoute('/reservar/mislata', SLUG)).toEqual({
      action: 'rewrite',
      path: '/book/garcia',
    });
    expect(resolveCustomDomainRoute('/reservar/l/en', SLUG)).toEqual({
      action: 'rewrite',
      path: '/book/garcia/l/en',
    });
    expect(resolveCustomDomainRoute('/reservar/mislata/l/en', SLUG)).toEqual({
      action: 'rewrite',
      path: '/book/garcia/l/en',
    });
    expect(bookCentroFromPath('/reservar/mislata')).toBe('mislata');
    expect(bookCentroFromPath('/reservar/mislata/l/en')).toBe('mislata');
    expect(bookCentroFromPath('/reservar')).toBeNull();
    expect(bookCentroFromPath('/reservar/l/en')).toBeNull();
    expect(bookCentroFromPath('/book/garcia')).toBeNull();
    expect(bookCentroFromPath('/reservar/el%20sur')).toBe('el sur');
  });

  it('/contacto y /precios → su página de sección; un local no puede llamarse así', () => {
    expect(resolveCustomDomainRoute('/contacto', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/contacto',
    });
    expect(resolveCustomDomainRoute('/precios', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/precios',
    });
    expect(RESERVED_FACILITY_SLUGS.has('contacto')).toBe(true);
    expect(RESERVED_FACILITY_SLUGS.has('precios')).toBe(true);
  });

  it('un segmento suelto → reescribe a la página del local', () => {
    expect(resolveCustomDomainRoute('/local-norte', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/local-norte',
    });
  });

  it('/blog (un segmento) → reescribe al listado del blog', () => {
    expect(resolveCustomDomainRoute('/blog', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/blog',
    });
  });

  it('/blog/<postSlug> (dos segmentos) → reescribe a la entrada del blog', () => {
    expect(resolveCustomDomainRoute('/blog/como-organizar-tu-trastero', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/blog/como-organizar-tu-trastero',
    });
  });

  it('rutas públicas del inquilino pasan tal cual', () => {
    for (const p of ['/portal', '/portal/consume', '/sign/abc', '/pay/redsys/ok', '/review/tok']) {
      expect(resolveCustomDomainRoute(p, SLUG)).toEqual({ action: 'next' });
    }
  });

  it('la landing y el booking directos pasan tal cual (no se re-reescriben)', () => {
    expect(resolveCustomDomainRoute('/s/garcia', SLUG)).toEqual({ action: 'next' });
    expect(resolveCustomDomainRoute('/book/garcia', SLUG)).toEqual({ action: 'next' });
  });

  it('rutas de panel/auth/admin → redirect a la plataforma', () => {
    for (const p of ['/login', '/dashboard', '/settings/branding', '/admin/tenants', '/register']) {
      expect(resolveCustomDomainRoute(p, SLUG)).toEqual({
        action: 'redirectToPlatform',
        path: p,
      });
    }
  });

  it('widget: el del propio tenant se sirve en su dominio; el de otro, en la plataforma', () => {
    expect(resolveCustomDomainRoute(`/widget/${SLUG}`, SLUG)).toEqual({ action: 'next' });
    expect(resolveCustomDomainRoute('/widget/otro', SLUG)).toEqual({
      action: 'redirectToPlatform',
      path: '/widget/otro',
    });
    expect(resolveCustomDomainRoute(`/widget/${SLUG}`, SLUG, { externalSite: true })).toEqual({
      action: 'next',
    });
  });

  it('assets y ficheros estáticos pasan tal cual', () => {
    for (const p of [
      '/_next/static/chunk.js',
      '/api/csp-report',
      '/sw.js',
      '/manifest.webmanifest',
      '/icon.svg',
      '/favicon.ico',
    ]) {
      expect(resolveCustomDomainRoute(p, SLUG)).toEqual({ action: 'next' });
    }
  });

  it('rutas multi-segmento no reconocidas: 404 del negocio, nunca una página de la plataforma', () => {
    expect(resolveCustomDomainRoute('/algo/profundo/aqui', SLUG)).toEqual({
      action: 'rewrite',
      path: '/s/garcia/algo/profundo/aqui',
    });
    // Páginas de TrasterOS que antes se pintaban bajo el dominio del cliente.
    for (const p of [
      '/funcionalidades/control-de-accesos',
      '/soluciones/operadores-self-storage',
      '/tenant-site/otro/pagina',
      '/tenant-seo/otro/sitemap',
    ]) {
      const route = resolveCustomDomainRoute(p, SLUG);
      expect(route).toEqual({ action: 'rewrite', path: `/s/garcia${p}` });
    }
  });

  it('RESERVED_FACILITY_SLUGS: los que vienen de un prefijo real nunca resuelven como página de local', () => {
    // Invariante: si un local pudiera tener uno de estos slugs, su página
    // quedaría inalcanzable bajo dominio propio — otra ruta (portal, login,
    // reserva…) se lo come ANTES de llegar a la regla genérica de 1 segmento.
    // Excluye `l`/`blog`/`contacto`/`precios`/`promo`: esos SÍ producen el mismo
    // rewrite genérico (`/s/<slug>/blog`) — su protección no está aquí, sino en
    // que Next.js resuelve esa carpeta estática antes que la dinámica `[facility]`.
    expect(RESERVED_FACILITY_SLUGS.size).toBeGreaterThan(2);
    for (const slug of RESERVED_FACILITY_SLUGS) {
      if (
        [
          'l',
          'blog',
          'contacto',
          'precios',
          'promo',
          'aviso-legal',
          'privacidad',
          'cookies',
          'condiciones-contratacion',
        ].includes(slug)
      )
        continue;
      const route = resolveCustomDomainRoute(`/${slug}`, SLUG);
      expect(route).not.toEqual({ action: 'rewrite', path: `/s/${SLUG}/${slug}` });
    }
  });

  it('RESERVED_FACILITY_SLUGS incluye `l` y `blog` (protegidos por precedencia de rutas de Next, no por el resolver)', () => {
    expect(RESERVED_FACILITY_SLUGS.has('l')).toBe(true);
    expect(RESERVED_FACILITY_SLUGS.has('blog')).toBe(true);
  });
});

describe('resolveCustomDomainRoute — modo web externa (opts.externalSite)', () => {
  const opts = { externalSite: true };

  it('raíz → reescribe al proxy sin ruta extra', () => {
    expect(resolveCustomDomainRoute('/', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia',
    });
  });

  it('ficheros (style.css, imágenes en subcarpetas…) → reescriben al proxy con la ruta completa', () => {
    expect(resolveCustomDomainRoute('/style.css', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia/style.css',
    });
    expect(resolveCustomDomainRoute('/img/logo.png', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia/img/logo.png',
    });
  });

  it('rutas anidadas arbitrarias (subpáginas de su web) → reescriben al proxy', () => {
    expect(resolveCustomDomainRoute('/sobre-nosotros', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia/sobre-nosotros',
    });
    expect(resolveCustomDomainRoute('/blog/2026/post', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia/blog/2026/post',
    });
  });

  it('los textos legales los sirve la plataforma, no el proxy', () => {
    for (const doc of ['aviso-legal', 'privacidad', 'cookies', 'condiciones-contratacion']) {
      expect(resolveCustomDomainRoute(`/${doc}`, SLUG, opts)).toEqual({
        action: 'rewrite',
        path: `/s/garcia/${doc}`,
      });
    }
    // Una subpágina con ese nombre en su web sigue siendo de su web.
    expect(resolveCustomDomainRoute('/privacidad/otra', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/tenant-site/garcia/privacidad/otra',
    });
  });

  it('el alias /reservar sigue siendo del booking de la plataforma, no del proxy', () => {
    expect(resolveCustomDomainRoute('/reservar', SLUG, opts)).toEqual({
      action: 'rewrite',
      path: '/book/garcia',
    });
  });

  it('portal/firma/pago/reseña siguen intactos', () => {
    for (const p of ['/portal', '/portal/consume', '/sign/abc', '/pay/redsys/ok', '/review/tok']) {
      expect(resolveCustomDomainRoute(p, SLUG, opts)).toEqual({ action: 'next' });
    }
  });

  it('panel/auth/admin siguen redirigiendo a la plataforma', () => {
    expect(resolveCustomDomainRoute('/dashboard', SLUG, opts)).toEqual({
      action: 'redirectToPlatform',
      path: '/dashboard',
    });
  });

  it('_next y /api siempre pasan tal cual (incluso con externalSite)', () => {
    expect(resolveCustomDomainRoute('/_next/static/chunk.js', SLUG, opts)).toEqual({
      action: 'next',
    });
    expect(resolveCustomDomainRoute('/api/csp-report', SLUG, opts)).toEqual({ action: 'next' });
  });

  it('sin opts (o externalSite:false), el comportamiento no cambia', () => {
    expect(resolveCustomDomainRoute('/style.css', SLUG)).toEqual({ action: 'next' });
    expect(resolveCustomDomainRoute('/style.css', SLUG, { externalSite: false })).toEqual({
      action: 'next',
    });
    expect(resolveCustomDomainRoute('/local-norte', SLUG, { externalSite: false })).toEqual({
      action: 'rewrite',
      path: '/s/garcia/local-norte',
    });
  });
});
