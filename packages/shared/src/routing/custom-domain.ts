/**
 * Mapeo de rutas para un dominio propio de tenant (white-label). Cuando un
 * request llega por `midominio.com`, el middleware del web resuelve el `slug`
 * del tenant y aplica esta función (pura, testeable) para decidir qué hacer con
 * cada `pathname`:
 *
 *  - `rewrite`: reescritura interna (la URL del usuario NO cambia) hacia la
 *    ruta real de la landing/booking del tenant.
 *  - `redirectToPlatform`: rutas de panel/auth/admin que NO deben servirse bajo
 *    la marca del cliente → 308 al dominio de la plataforma (el middleware
 *    antepone `https://<plataforma>`).
 *  - `next`: pasa tal cual (assets, portal, firma, pago, la propia landing).
 *    Solo lo que está en esta lista: cualquier otra ruta se reescribe a una
 *    dirección del negocio que no existe (su 404), nunca a una página de la
 *    plataforma.
 *
 * `opts.externalSite`: el tenant sirve su web PROPIA (alojada fuera de la
 * plataforma) vía proxy inverso en `/tenant-site/<slug>/<path>` — ver
 * `apps/web/src/app/(public)/tenant-site`. En ese modo, cualquier ruta no
 * reservada (incluidos ficheros y rutas anidadas) se reescribe hacia ahí en
 * vez de hacia la landing/facility de nuestras plantillas.
 */
export type CustomDomainRoute =
  | { action: 'next' }
  | { action: 'rewrite'; path: string }
  | { action: 'redirectToPlatform'; path: string };

/** Prefijos que se sirven tal cual en un dominio propio (públicos del inquilino). */
// `/g` = enlaces cortos de los carteles: los sirve la plataforma también con web externa.
const PASS_PREFIXES = [
  '/portal',
  '/sign',
  '/pay',
  '/review',
  '/s',
  '/book',
  '/g',
  '/_next',
  '/api',
];

/** Rutas de panel/auth/admin: se redirigen al dominio de la plataforma. */
const PLATFORM_PREFIXES = [
  '/login',
  '/register',
  '/dashboard',
  '/settings',
  '/admin',
  '/forgot-password',
  '/forgot-password-sent',
  '/reset-password',
  '/verify-email',
  '/verify-email-sent',
  '/invite',
  '/security',
];

/**
 * Widget de reserva para webs ajenas: en el dominio propio se sirve el del
 * propio tenant (`/widget/<su slug>`); el de otro negocio, en la plataforma.
 */
const WIDGET_PREFIX = '/widget';

/**
 * Secciones de la web de una página con dirección propia en el dominio del
 * tenant (las usan las campañas de Google Ads): cargan la web y bajan solas a
 * la sección. Se sirven con `/s/<slug>/<sección>` (regla de 1 segmento).
 */
export const LANDING_SECTION_PATHS = ['contacto', 'precios'] as const;
export type LandingSection = (typeof LANDING_SECTION_PATHS)[number];

/** Ruta amigable de reserva en el dominio propio → booking del tenant. */
const BOOK_ALIAS = '/reservar';

/** Landings de promoción: `/promo/<nombre>` en el dominio propio. */
export const PROMO_PREFIX = 'promo';

/**
 * Textos legales de la web del tenant (`/aviso-legal`, `/privacidad`,
 * `/cookies`, `/condiciones-contratacion`). Los sirve SIEMPRE la plataforma,
 * también con web externa: el inquilino acepta las condiciones de contratación
 * al firmar y el enlace tiene que abrir el texto vigente, no la web del tenant.
 */
const TENANT_LEGAL_PATHS = [
  'aviso-legal',
  'privacidad',
  'cookies',
  'condiciones-contratacion',
] as const;

/**
 * Segmentos que un `publicSlug` de facility NUNCA puede usar bajo un dominio
 * propio: colisionarían con una ruta real (reescrita ANTES que la regla
 * genérica de 1 segmento en `resolveCustomDomainRoute` — portal/login/
 * reserva/etc. siempre ganan) y ese local quedaría inalcanzable en
 * `midominio.com/<slug>`. Fuente única derivada de los mismos prefijos que
 * usa el resolver, más `l`/`blog` — los 2 segmentos "de sitio" que no vienen
 * de un prefijo sino de carpetas reales bajo `/s/[slug]/` (idioma y blog).
 */
export const RESERVED_FACILITY_SLUGS: ReadonlySet<string> = new Set([
  ...PASS_PREFIXES.map((p) => p.slice(1)),
  ...PLATFORM_PREFIXES.map((p) => p.slice(1)),
  WIDGET_PREFIX.slice(1),
  BOOK_ALIAS.slice(1),
  'l',
  'blog',
  PROMO_PREFIX,
  // Direcciones fijas de la web (`/contacto`, `/precios`) para campañas.
  ...LANDING_SECTION_PATHS,
  // Textos legales de la web del tenant.
  ...TENANT_LEGAL_PATHS,
]);

/**
 * `/reservar[/<centro>][/l/<idioma>]` → `/book/<slug>[/l/<idioma>]`. El centro
 * no viaja en la ruta reescrita: la página de reserva lo lee de la URL que ve
 * el navegador (`bookCentroFromPath`) y lo deja preseleccionado.
 */
function bookRewritePath(pathname: string, slug: string): string {
  const rest = pathname.slice(BOOK_ALIAS.length).split('/').filter(Boolean);
  const localeAt = rest[0] === 'l' ? 0 : rest[1] === 'l' ? 1 : -1;
  const locale = localeAt >= 0 ? rest[localeAt + 1] : undefined;
  return locale ? `/book/${slug}/l/${locale}` : `/book/${slug}`;
}

/**
 * Centro de una URL de reserva del dominio propio (`/reservar/mislata` →
 * `mislata`), o null (`/reservar`, `/reservar/l/en`, otra ruta).
 */
export function bookCentroFromPath(pathname: string): string | null {
  if (!matchesPrefix(pathname, BOOK_ALIAS)) return null;
  const first = pathname.slice(BOOK_ALIAS.length).split('/').filter(Boolean)[0];
  if (!first || first === 'l') return null;
  try {
    return decodeURIComponent(first);
  } catch {
    return first;
  }
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** ¿El path apunta a un archivo (tiene extensión en el último segmento)? */
function looksLikeFile(pathname: string): boolean {
  const last = pathname.split('/').pop() ?? '';
  return last.includes('.');
}

export function resolveCustomDomainRoute(
  pathname: string,
  slug: string,
  opts?: { externalSite?: boolean },
): CustomDomainRoute {
  const externalSite = opts?.externalSite ?? false;

  // Internals de Next (chunks, HMR…) siempre pasan tal cual.
  if (pathname.startsWith('/_next') || pathname.startsWith('/api')) {
    return { action: 'next' };
  }

  // robots.txt y sitemap.xml propios del dominio (los de la plataforma apuntan
  // a trasteros.pro). Con web externa, son los de esa web (el proxy).
  if (!externalSite && (pathname === '/robots.txt' || pathname === '/sitemap.xml')) {
    return {
      action: 'rewrite',
      path: `/tenant-seo/${slug}/${pathname === '/robots.txt' ? 'robots' : 'sitemap'}`,
    };
  }

  // Ficheros estáticos de la PLATAFORMA (sw.js, manifests, iconos, robots,
  // sitemap…) pasan tal cual — salvo en modo `externalSite`, donde cualquier
  // fichero (style.css, script.js, img/logo.png…) pertenece a la web propia
  // del tenant, no a la nuestra, y debe proxearse (más abajo).
  if (!externalSite && looksLikeFile(pathname)) {
    return { action: 'next' };
  }

  // Rutas públicas del inquilino (portal, firma, pago, reseña, landing, booking).
  if (PASS_PREFIXES.some((p) => matchesPrefix(pathname, p))) {
    return { action: 'next' };
  }

  // Widget: el del tenant se sirve en su dominio; cualquier otro, en la plataforma.
  if (matchesPrefix(pathname, WIDGET_PREFIX)) {
    const widgetSlug = pathname.split('/').filter(Boolean)[1];
    return widgetSlug === slug
      ? { action: 'next' }
      : { action: 'redirectToPlatform', path: pathname };
  }

  // Panel / auth / admin → al dominio de la plataforma.
  if (PLATFORM_PREFIXES.some((p) => matchesPrefix(pathname, p))) {
    return { action: 'redirectToPlatform', path: pathname };
  }

  // Alias de reserva → booking del tenant. Es una función de la PLATAFORMA
  // (crea un contrato), no de la web propia del tenant → aplica también con
  // `externalSite` (antes del proxy catch-all, para no perderlo ahí).
  if (matchesPrefix(pathname, BOOK_ALIAS)) {
    return { action: 'rewrite', path: bookRewritePath(pathname, slug) };
  }

  // Landing de promoción (`/promo/<nombre>`): la pinta la plataforma, también
  // para quien tiene una web externa (los flyers y anuncios apuntan aquí).
  const promoParts = pathname.split('/').filter(Boolean);
  if (promoParts[0] === PROMO_PREFIX && promoParts.length === 2) {
    return { action: 'rewrite', path: `/s/${slug}/${PROMO_PREFIX}/${promoParts[1]}` };
  }

  // Textos legales: los de la plataforma, también con web externa.
  const legalParts = pathname.split('/').filter(Boolean);
  if (
    legalParts.length === 1 &&
    (TENANT_LEGAL_PATHS as readonly string[]).includes(legalParts[0] ?? '')
  ) {
    return { action: 'rewrite', path: `/s/${slug}/${legalParts[0]}` };
  }

  // Imagen para redes de la web del negocio (`og:image` de la portada, las
  // landings y los legales): la genera la plataforma, también con web externa
  // (si no, las landings y los legales servidos aquí apuntaban a una imagen
  // que el proxy pedía a la web externa).
  if (pathname === '/share_image') {
    return { action: 'rewrite', path: `/s/${slug}/share_image` };
  }

  if (externalSite) {
    // Cualquier otra ruta (raíz, ficheros, rutas anidadas) → proxy hacia la
    // web externa del tenant.
    const rest = pathname === '/' ? '' : pathname;
    return { action: 'rewrite', path: `/tenant-site/${slug}${rest}` };
  }

  // Versión en otro idioma (`/l/<idioma>[/<local>|/blog[/<entrada>]]`): la
  // misma web bajo `/s/<slug>/l/<idioma>/…`. Sin esta regla daba 404 (y a
  // ella apuntan el selector de idioma y los `hreflang`).
  const localeParts = pathname.split('/').filter(Boolean);
  if (localeParts[0] === 'l' && localeParts.length >= 2) {
    const [, locale, ...rest] = localeParts;
    const base = `/s/${slug}/l/${locale}`;
    if (rest.length === 0) return { action: 'rewrite', path: base };
    if (rest.length === 1) return { action: 'rewrite', path: `${base}/${rest[0]}` };
    if (rest.length === 2 && rest[0] === 'blog') {
      return { action: 'rewrite', path: `${base}/blog/${rest[1]}` };
    }
    return notFoundInTenantSite(pathname, slug);
  }

  // Raíz → landing del tenant.
  if (pathname === '/') {
    return { action: 'rewrite', path: `/s/${slug}` };
  }

  // Un único segmento (p. ej. `/local-norte`, o `/blog`) → página del local
  // del tenant o el listado del blog.
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 1) {
    return { action: 'rewrite', path: `/s/${slug}/${segments[0]}` };
  }

  // Entrada del blog (`/blog/<postSlug>`, dos segmentos).
  if (segments.length === 2 && segments[0] === 'blog') {
    return { action: 'rewrite', path: `/s/${slug}/blog/${segments[1]}` };
  }

  // Cualquier otra cosa no es de la web del negocio: 404 del negocio. Antes
  // pasaba tal cual y se servían páginas de TrasterOS (`/funcionalidades/…`,
  // `/soluciones/…`, `/tenant-site/…`) bajo el dominio del cliente.
  return notFoundInTenantSite(pathname, slug);
}

/**
 * Ruta que no existe dentro de la web del negocio: Next responde su 404 (la
 * del negocio, porque la petición lleva su cabecera), sin pintar nada de la
 * plataforma.
 */
function notFoundInTenantSite(pathname: string, slug: string): CustomDomainRoute {
  return { action: 'rewrite', path: `/s/${slug}${pathname}` };
}
