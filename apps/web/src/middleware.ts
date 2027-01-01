import {
  hostNameOf,
  isNoindexPath,
  isReservedTenantSlug,
  legacySiteRest,
  legacySiteTarget,
  replacedFacilityPath,
  RESOLVE_SUBDOMAIN_NOT_FOUND,
  type ResolveSubdomainDto,
  resolveCustomDomainRoute,
  subdomainRedirectTarget,
  TENANT_SUBDOMAIN_HEADER,
  TENANT_SUBDOMAIN_ROBOTS,
  tenantSubdomainOf,
} from '@storageos/shared';
import { type NextRequest, NextResponse } from 'next/server';

import { IS_STAGING, SESSION_COOKIE } from '@/lib/app-env';
import { SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

/**
 * Middleware combinado:
 *
 * 1. Dominio propio de tenant (white-label): si el `Host` no es el de la
 *    plataforma, resuelve el `slug` del tenant (con caché) y reescribe/redirige
 *    según `resolveCustomDomainRoute` (la raíz sirve la landing del tenant, las
 *    rutas de panel van al dominio de la plataforma, el resto pasa tal cual).
 * 2. Protege rutas autenticadas (/dashboard, /settings): redirige a /login si
 *    no hay refresh cookie.
 * 3. Para /widget/*: aplica cabeceras CSP que permiten el embebido en iframe.
 */
const PROTECTED = ['/dashboard', '/settings'];

/**
 * Páginas sin valor para los buscadores (acceso, enlaces de un solo uso, reserva,
 * pagos, portal, panel…), también en los dominios propios de los tenants: se
 * piden «no indexar» con `X-Robots-Tag` (muchas son componentes de cliente que
 * no pueden declarar metadatos). La lista vive en `@storageos/shared`: la usan
 * también las metaetiquetas, `robots.txt` y SEO Avanzado. La ruta que se mira
 * es la que ve el navegador (`/reservar…`), no la reescrita (`/book/…`).
 */
function withNoindex(pathname: string, res: NextResponse): NextResponse {
  if (IS_STAGING || isNoindexPath(pathname)) {
    res.headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  return res;
}
const API_URL = SERVER_API_URL;

function hostFromUrl(u: string | undefined): string | null {
  if (!u) return null;
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return null;
  }
}

const PLATFORM_HOST = hostFromUrl(
  process.env.NEXT_PUBLIC_SITE_URL ?? process.env.NEXT_PUBLIC_WEB_URL,
);

/** Protocolo de la plataforma (`https:` en producción, `http:` en desarrollo). */
const PLATFORM_PROTOCOL = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_SITE_URL ?? 'https://localhost').protocol;
  } catch {
    return 'https:';
  }
})();

/** ¿El host es el de la plataforma (o dev: localhost / IP)? */
function isPlatformHost(host: string): boolean {
  const name = host.split(':')[0] ?? '';
  if (PLATFORM_HOST && host === PLATFORM_HOST) return true;
  return name === 'localhost' || name === '127.0.0.1' || /^[0-9.]+$/.test(name);
}

interface DomainResolution {
  slug: string | null;
  hasExternalSite: boolean;
  /** El dominio guardado: la forma con o sin `www.` redirige a él. */
  canonicalHost: string | null;
}

const NO_DOMAIN: DomainResolution = { slug: null, hasExternalSite: false, canonicalHost: null };

/**
 * Resultado de preguntar al API. `unavailable`: no respondió (red, 5xx, 429,
 * tiempo agotado). No es lo mismo que «no existe»: con el API caído o
 * reiniciando, un dominio propio no puede pasar a servir la web de la
 * plataforma ni dar 404 en sus páginas (Google las retiraría).
 */
type Lookup<T> = { kind: 'ok'; value: T } | { kind: 'not_found' } | { kind: 'unavailable' };

/** Tiempo máximo de cada consulta del middleware al API: un API colgado no cuelga cada visita. */
const LOOKUP_TIMEOUT_MS = 3_000;

async function lookup<T>(url: string): Promise<Lookup<T>> {
  try {
    const res = await fetch(url, {
      headers: internalApiHeaders(),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (res.status === 404) return { kind: 'not_found' };
    if (!res.ok) return { kind: 'unavailable' };
    return { kind: 'ok', value: (await res.json()) as T };
  } catch {
    return { kind: 'unavailable' };
  }
}

/**
 * Caché host → resolución. En self-hosted (proceso node) el estado del módulo
 * persiste entre peticiones. Solo se guardan respuestas del API (encontrado o
 * «no es de nadie»), nunca un fallo. La última resolución buena se conserva un
 * rato más (`STALE_MS`) para seguir sirviendo la web si el API no responde.
 */
interface CacheEntry<T> {
  value: T;
  /** Hasta cuándo vale sin volver a preguntar. */
  exp: number;
  /** Hasta cuándo se puede usar si el API no responde. */
  staleUntil: number;
}
const DOMAIN_TTL_MS = 60_000;
const STALE_MS = 60 * 60_000;
const DOMAIN_CACHE_MAX = 2_000;

function remember<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, now: number): void {
  // Tamaño máximo: cualquiera puede mandar peticiones con un `Host` inventado
  // y la caché no debe crecer sin límite (se descarta la entrada más antigua).
  cache.delete(key);
  if (cache.size >= DOMAIN_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, exp: now + DOMAIN_TTL_MS, staleUntil: now + DOMAIN_TTL_MS + STALE_MS });
}

/**
 * Lo que se sabe de una clave: el valor fresco; si el API no responde, el último
 * bueno todavía usable; o `null` (API caído y nada guardado).
 */
async function cachedLookup<R, T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  url: string,
  map: (raw: R) => T,
  notFound: T,
): Promise<T | null> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.exp > now) return cached.value;
  const result = await lookup<R>(url);
  if (result.kind === 'ok') {
    const value = map(result.value);
    remember(cache, key, value, now);
    return value;
  }
  if (result.kind === 'not_found') {
    remember(cache, key, notFound, now);
    return notFound;
  }
  return cached && cached.staleUntil > now ? cached.value : null;
}

const domainCache = new Map<string, CacheEntry<DomainResolution>>();

/** Resolución de un dominio propio; `null` si el API no responde. */
function resolveSlug(host: string): Promise<DomainResolution | null> {
  return cachedLookup<
    { tenantSlug?: string; hasExternalSite?: boolean; canonicalHost?: string },
    DomainResolution
  >(
    domainCache,
    host,
    `${API_URL}/public/landing/resolve-domain?host=${encodeURIComponent(host)}`,
    (data) => ({
      slug: data.tenantSlug ?? null,
      hasExternalSite: data.hasExternalSite ?? false,
      canonicalHost: data.canonicalHost ?? null,
    }),
    NO_DOMAIN,
  );
}

// Subdominios `<slug>.<plataforma>` y `/s/<slug>`: la misma caché que los dominios propios.
const subdomainCache = new Map<string, CacheEntry<ResolveSubdomainDto>>();

/** Resolución de un subdominio; `null` si el API no responde. */
function resolveSubdomainCached(slug: string): Promise<ResolveSubdomainDto | null> {
  return cachedLookup<ResolveSubdomainDto, ResolveSubdomainDto>(
    subdomainCache,
    slug,
    `${API_URL}/public/landing/resolve-subdomain?slug=${encodeURIComponent(slug)}`,
    // Un API anterior a `ready` no lo manda: se trata como «sin configurar».
    (data) => ({ ...data, ready: data.ready === true }),
    RESOLVE_SUBDOMAIN_NOT_FOUND,
  );
}

/** Respuesta 404 para un subdominio que no sirve la web: nunca se indexa. */
function subdomainNotFound(): NextResponse {
  return new NextResponse('No encontrado', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Robots-Tag': TENANT_SUBDOMAIN_ROBOTS,
    },
  });
}

/**
 * El API no responde y no hay nada guardado: 503 con `Retry-After`. Google
 * vuelve más tarde y no retira las páginas (con un 404 o la web de la
 * plataforma, sí).
 */
function serviceUnavailable(): NextResponse {
  return new NextResponse(
    'Servicio no disponible temporalmente. Vuelve a intentarlo en un momento.',
    {
      status: 503,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Retry-After': '120',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': TENANT_SUBDOMAIN_ROBOTS,
      },
    },
  );
}

/**
 * `<slug>.<plataforma>` (SEO web D4): 308 al dominio propio verificado, o la web
 * del negocio con `noindex` (sin dominio propio y publicada), o 404.
 */
async function subdomainResponse(req: NextRequest, slug: string): Promise<NextResponse> {
  const { pathname, search } = req.nextUrl;
  const info = await resolveSubdomainCached(slug);
  const parts = pathname.split('/').filter(Boolean);
  // `/s/<slug>…` en el propio subdominio: la ruta limpia (sin pasar por `/s/`).
  const ownLegacy = parts[0] === 's' && parts[1] === slug;
  const cleanPath = ownLegacy ? (legacySiteRest(pathname, slug) ?? '/') : pathname;
  // Al redirigir (al dominio propio o desde `/s/<slug>`), la ficha que sustituye
  // su ciudad (D1) va directa a la página de la ciudad: un salto y no dos.
  const finalPath = replacedFacilityPath(cleanPath, info?.replacedFacilities);
  // Aislamiento (D4): el subdominio solo sirve la web de SU negocio.
  const foreign = (parts[0] === 's' || parts[0] === 'book') && !!parts[1] && parts[1] !== slug;
  let res: NextResponse;
  if (foreign) {
    res = subdomainNotFound();
  } else if (!info) {
    // El API no responde: ni 404 ni otra web (la página volverá en un momento).
    res = serviceUnavailable();
  } else if (!info.found) {
    res = subdomainNotFound();
  } else if (info.redirectHost) {
    const target = subdomainRedirectTarget({
      customDomain: info.redirectHost,
      pathname: finalPath,
      search,
    });
    res = NextResponse.redirect(new URL(target.path, `https://${target.host}`), 308);
  } else if (!info.serves) {
    res = subdomainNotFound();
  } else if (ownLegacy) {
    const hostHeader = req.headers.get('host') ?? `${slug}.${PLATFORM_HOST ?? ''}`;
    res = NextResponse.redirect(
      new URL(`${finalPath}${search}`, `${PLATFORM_PROTOCOL}//${hostHeader}`),
      308,
    );
  } else {
    const route = resolveCustomDomainRoute(pathname, slug);
    const headers = cleanHeaders(req);
    headers.set('x-storageos-tenant-slug', slug);
    headers.set(TENANT_SUBDOMAIN_HEADER, '1');
    if (route.action === 'rewrite') {
      const url = req.nextUrl.clone();
      url.pathname = route.path;
      headers.set('x-storageos-tenant-public', '1');
      res = NextResponse.rewrite(url, { request: { headers } });
    } else if (route.action === 'redirectToPlatform' && PLATFORM_HOST) {
      res = NextResponse.redirect(
        new URL(`${pathname}${search}`, `${PLATFORM_PROTOCOL}//${PLATFORM_HOST}`),
        308,
      );
    } else {
      res = NextResponse.next({ request: { headers } });
    }
  }
  res.headers.set('X-Robots-Tag', TENANT_SUBDOMAIN_ROBOTS);
  return res;
}

/**
 * `trasteros.pro/s/<slug>…` (SEO web D4): 308 al dominio propio verificado o al
 * subdominio del negocio, con la misma ruta. Null si no hay negocio con ese
 * identificador (la página responde su 404 de siempre) o si su subdominio aún no
 * está configurado (sin Proxy Host ni certificado, el 308 rompería la web:
 * `/s/<slug>` la sigue sirviendo).
 */
async function legacySiteRedirect(
  req: NextRequest,
  pathname = req.nextUrl.pathname,
): Promise<NextResponse | null> {
  const { search } = req.nextUrl;
  const slug = pathname.split('/')[2] ?? '';
  if (!slug || !PLATFORM_HOST || isReservedTenantSlug(slug)) return null;
  const info = await resolveSubdomainCached(slug);
  if (!info) return serviceUnavailable();
  if (!info.found) return null;
  if (!info.redirectHost && !info.ready) return null;
  const rest = legacySiteRest(pathname, slug);
  if (rest === null) return null;
  // La ficha de un local que sustituye su ciudad (D1) va directa a la página
  // de la ciudad: un salto y no dos (subdominio y, de ahí, la ciudad).
  const finalRest = replacedFacilityPath(rest, info.replacedFacilities);
  const target = legacySiteTarget({
    pathname: `/s/${slug}${finalRest === '/' ? '' : finalRest}`,
    search,
    slug,
    customDomain: info.redirectHost,
    platformHost: PLATFORM_HOST,
  });
  if (!target) return null;
  const protocol = info.redirectHost ? 'https:' : PLATFORM_PROTOCOL;
  return NextResponse.redirect(new URL(target.path, `${protocol}//${target.host}`), 308);
}

/**
 * Cabeceras que solo pone este middleware (dominio propio del tenant). Si las
 * manda el navegador se quitan: con ellas cualquiera podía servir en la
 * plataforma páginas que solo existen en un dominio propio.
 */
const INTERNAL_HEADERS = [
  'x-storageos-tenant-slug',
  'x-storageos-tenant-public',
  'x-storageos-head',
  'x-storageos-pathname',
  TENANT_SUBDOMAIN_HEADER,
];

function cleanHeaders(req: NextRequest): Headers {
  const headers = new Headers(req.headers);
  for (const h of INTERNAL_HEADERS) headers.delete(h);
  // Una petición HEAD solo comprueba el enlace (no es una visita): las páginas
  // no ven el método, así que se lo dice esta cabecera (el QR no cuenta el clic).
  if (req.method === 'HEAD') headers.set('x-storageos-head', '1');
  // La ruta que pidió el navegador (la reescrita no se ve desde una página 404):
  // la página 404 la usa para elegir la neutral de los negocios o la de la plataforma.
  headers.set('x-storageos-pathname', req.nextUrl.pathname);
  return headers;
}

/** Sigue con la petición, sin las cabeceras internas que trajera el navegador. */
function passThrough(req: NextRequest): NextResponse {
  return NextResponse.next({ request: { headers: cleanHeaders(req) } });
}

/** El widget se incrusta en webs ajenas: se permite mostrarlo en un iframe. */
function allowWidgetFraming(res: NextResponse): NextResponse {
  res.headers.set('X-Frame-Options', 'ALLOWALL');
  res.headers.set(
    'Content-Security-Policy',
    "frame-ancestors *; default-src 'self' 'unsafe-inline' data:; img-src 'self' data: https:; connect-src 'self' http: https:;",
  );
  return res;
}

function platformProtection(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;

  if (pathname.startsWith('/widget/')) return allowWidgetFraming(passThrough(req));

  const isProtected = PROTECTED.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  if (!isProtected) return passThrough(req);

  const refresh = req.cookies.get(SESSION_COOKIE);
  if (refresh && refresh.value) return passThrough(req);
  // Sesión de soporte abierta desde el panel admin: el token vive en la pestaña
  // (sessionStorage), no en cookie. Esta marca solo evita mandar al login; sin
  // token válido, la propia página lleva al login.
  if (
    req.cookies.get('storageos_impersonation')?.value ||
    req.nextUrl.searchParams.has('impersonation')
  ) {
    return passThrough(req);
  }

  const url = req.nextUrl.clone();
  url.pathname = '/login';
  // Vuelve a la misma página con su consulta (el enlace de una propuesta lleva
  // el plan, el ciclo y el cupón: sin ellos se perdían al iniciar sesión).
  url.search = '';
  url.searchParams.set('next', `${pathname}${req.nextUrl.search}`);
  return NextResponse.redirect(url);
}

export async function middleware(req: NextRequest): Promise<NextResponse> {
  const host = (req.headers.get('host') ?? '').toLowerCase();
  const { pathname, search } = req.nextUrl;

  // --- Barra final: aquí y no en Next (`skipTrailingSlashRedirect`) ---
  // Next la quitaba antes del middleware con su propio 308, así que
  // `trasteros.pro/s/<slug>/` hacía dos saltos (quitar la barra y, después, al
  // subdominio o dominio propio). Ahora `/s/<slug>/…/` va en uno a su web final
  // y el resto, como antes, a la misma dirección sin barra.
  if (pathname.length > 1 && pathname.endsWith('/')) {
    // Barras repetidas (y `\`) en una: `//otro.example/` no puede acabar en un
    // 308 a `//otro.example`, que el navegador leería como otro host.
    const stripped = pathname.replace(/[\\/]+/g, '/').replace(/\/+$/, '') || '/';
    if (stripped.startsWith('/s/') && (!host || isPlatformHost(host))) {
      const moved = await legacySiteRedirect(req, stripped);
      if (moved) return moved;
    }
    // Mismo host y protocolo con el que llegó al proxy (`X-Forwarded-Proto`):
    // detrás de él la petición llega por http, y un `http://` sería otro salto.
    const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    const base = `${proto ? `${proto}:` : req.nextUrl.protocol}//${host || req.nextUrl.host}`;
    return NextResponse.redirect(new URL(`${stripped}${search}`, base), 308);
  }

  // --- Subdominio `<slug>.<plataforma>` de un negocio (SEO web D4) ---
  const subdomainSlug = host && PLATFORM_HOST ? tenantSubdomainOf(host, PLATFORM_HOST) : null;
  if (subdomainSlug) return subdomainResponse(req, subdomainSlug);

  // --- Dominio propio de tenant (white-label) ---
  if (host && !isPlatformHost(host)) {
    // `www.<plataforma>`: la misma web, sin duplicarla.
    if (PLATFORM_HOST && hostNameOf(host) === `www.${hostNameOf(PLATFORM_HOST)}`) {
      return NextResponse.redirect(
        new URL(`${pathname}${search}`, `${PLATFORM_PROTOCOL}//${PLATFORM_HOST}`),
        308,
      );
    }
    const resolution = await resolveSlug(host);
    // El API no responde (reinicio, caída) y no hay nada guardado: 503, nunca
    // la web de la plataforma ni un 404 en las páginas del negocio.
    if (!resolution) return serviceUnavailable();
    const { slug, hasExternalSite, canonicalHost } = resolution;
    // Con y sin `www.`: la forma que no se guardó redirige a la guardada.
    if (slug && canonicalHost && canonicalHost !== host.split(':')[0]) {
      return NextResponse.redirect(
        new URL(`${pathname}${search}`, `https://${canonicalHost}`),
        308,
      );
    }
    if (slug) {
      const route = resolveCustomDomainRoute(pathname, slug, { externalSite: hasExternalSite });
      // El tenant se identifica SIEMPRE por esta cabecera cuando se accede vía
      // su dominio propio (portal, login, cualquier página pública) — no
      // depende de que la URL lleve `?slug=` (que nuestras plantillas añaden,
      // pero una web externa del tenant o un enlace tecleado a mano no).
      // Aislamiento (B5, D4): en un dominio propio solo se sirve la web de SU
      // negocio. `/s/<otro>` y `/book/<otro>` dan 404; `/s/<el suyo>/…` va a la ruta limpia.
      const parts = pathname.split('/').filter(Boolean);
      const first = parts[0];
      const other = parts[1];
      if ((first === 's' || first === 'book') && other && other !== slug) {
        return withNoindex(pathname, subdomainNotFound());
      }
      if (first === 's' && other === slug) {
        const target = legacySiteTarget({
          pathname,
          search,
          slug,
          customDomain: canonicalHost ?? host.split(':')[0] ?? host,
          platformHost: PLATFORM_HOST ?? host,
        });
        if (target) {
          return NextResponse.redirect(new URL(target.path, `https://${target.host}`), 308);
        }
      }
      const headers = cleanHeaders(req);
      headers.set('x-storageos-tenant-slug', slug);
      if (route.action === 'rewrite') {
        const url = req.nextUrl.clone();
        url.pathname = route.path;
        // El rewrite es invisible para el navegador (la URL sigue siendo `/` o
        // `/reservar`): `usePathname()` en el cliente vería la ruta original,
        // no `route.path` — por eso se marca con una cabecera para que el
        // layout público (server) fuerce el marco "sin plataforma".
        headers.set('x-storageos-tenant-public', '1');
        return withNoindex(pathname, NextResponse.rewrite(url, { request: { headers } }));
      }
      if (route.action === 'redirectToPlatform' && PLATFORM_HOST) {
        return NextResponse.redirect(
          new URL(`${pathname}${search}`, `https://${PLATFORM_HOST}`),
          308,
        );
      }
      const res = NextResponse.next({ request: { headers } });
      return withNoindex(pathname, pathname.startsWith('/widget/') ? allowWidgetFraming(res) : res);
    }
    // Host que no es de ningún negocio (no registrado, sin verificar o en
    // pausa): 404 neutro. Nunca la web de la plataforma bajo un dominio ajeno
    // (canónica a trasteros.pro y páginas del negocio en 404). Sin el host de
    // la plataforma configurado no se puede saber qué es «ajeno»: pasa.
    if (PLATFORM_HOST) return subdomainNotFound();
  }

  // --- Dominio de la plataforma: `/s/<slug>` pasa a su dominio propio o subdominio ---
  if (pathname.startsWith('/s/')) {
    const moved = await legacySiteRedirect(req);
    if (moved) return moved;
  }

  // --- Dominio de la plataforma: protección de rutas + widget ---
  return withNoindex(pathname, platformProtection(req));
}

export const config = {
  // Corre en todo salvo los assets internos de Next (para detectar el Host en
  // cualquier ruta de un dominio propio). El coste en el dominio de plataforma
  // es una comprobación de host + prefijos (sin fetch).
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
