import { normalizeSeoUrl } from './diagnostics';

import type { SeoAlertCandidate, SeoAlertSeverity } from './alerts';

/**
 * Comprobación de la web tras cada despliegue (funcionalidad 6 de la segunda
 * revisión del SEO de las webs). Al arrancar una versión nueva, el worker pide
 * unas pocas páginas de cada web vigilada (portada, precios, contacto, un local
 * y lo primero del mapa del sitio) y las compara con la comprobación anterior:
 * si algo deja de ser indexable, da error del servidor o desaparece del mapa
 * del sitio, avisa (`seo.deploy_check`). Todo propio: sin Google ni SISTRIX.
 */

/** Páginas que se piden como mucho en cada comprobación. */
export const SEO_DEPLOY_CHECK_MAX_URLS = 20;
/** Direcciones del mapa del sitio que se guardan para comparar con la siguiente. */
export const SEO_DEPLOY_CHECK_MAX_SITEMAP_KEYS = 5000;
/** Mapas del sitio que se leen como mucho (el índice y sus primeros hijos). */
export const SEO_DEPLOY_CHECK_MAX_SITEMAPS = 6;

export const SEO_DEPLOY_PAGE_ROLES = [
  'home',
  'prices',
  'contact',
  'page',
  'facility',
  'sitemap',
] as const;
export type SeoDeployPageRole = (typeof SEO_DEPLOY_PAGE_ROLES)[number];

/** Una página pedida en la comprobación. */
export interface SeoDeployCheckPage {
  url: string;
  role: SeoDeployPageRole;
  /** Código de la primera respuesta (null si no respondió). */
  status: number | null;
  /** A dónde llevaba si redirigía. */
  finalUrl: string | null;
  error: string | null;
  /** `noindex` en la página o en la cabecera `X-Robots-Tag`. */
  noindex: boolean;
  canonical: string | null;
  /** Está en el mapa del sitio de esta comprobación. */
  inSitemap: boolean;
  /** Lo hace la web a propósito (reserva, legales, otro idioma…): su `noindex` no avisa. */
  intended: boolean;
}

export interface SeoDeployCheckSitemap {
  /** Se encontró algún mapa del sitio. */
  found: boolean;
  /** Se leyó entero (sin errores ni topes): solo así se compara lo que falta. */
  complete: boolean;
  /** Direcciones del mapa (normalizadas), como mucho `SEO_DEPLOY_CHECK_MAX_SITEMAP_KEYS`. */
  keys: string[];
  total: number;
  error: string | null;
}

export interface SeoDeployCheckResult {
  pages: SeoDeployCheckPage[];
  sitemap: SeoDeployCheckSitemap;
}

export const SEO_DEPLOY_PROBLEM_KINDS = [
  'server_error',
  'no_response',
  'became_error',
  'became_noindex',
  'home_noindex',
  'home_redirect_out',
  'left_sitemap',
  'sitemap_lost',
] as const;
export type SeoDeployProblemKind = (typeof SEO_DEPLOY_PROBLEM_KINDS)[number];

export const SEO_DEPLOY_PROBLEM_LABELS: Record<SeoDeployProblemKind, string> = {
  server_error: 'Error del servidor',
  no_response: 'No responde',
  became_error: 'Antes funcionaba y ahora da error',
  became_noindex: 'Ha dejado de ser indexable',
  home_noindex: 'La portada lleva «noindex»',
  home_redirect_out: 'La portada redirige fuera de la web',
  left_sitemap: 'Han desaparecido del mapa del sitio',
  sitemap_lost: 'El mapa del sitio ha desaparecido',
};

export interface SeoDeployProblem {
  kind: SeoDeployProblemKind;
  severity: SeoAlertSeverity;
  /** La página (o el mapa del sitio). */
  url: string;
  detail: string;
  /** Direcciones afectadas (las que salen del mapa del sitio), como mucho 20. */
  urls?: string[];
}

/** Lo que se enseña de una comprobación. */
export interface SeoDeployCheckDto {
  id: string;
  version: string;
  /** queued · running · done · failed */
  status: string;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  checkedUrls: number;
  problems: SeoDeployProblem[];
}

const hostOf = (url: string | null): string => {
  if (!url) return '';
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim());
  return (m?.[1] ?? '')
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/:\d+$/, '');
};
const pathOf = (url: string): string => {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(url.trim());
  return (m ? m[1] : url) || '/';
};
const blocked = (s: number | null) => s === 401 || s === 403 || s === 429;
const ok = (p: SeoDeployCheckPage) => p.status !== null && p.status >= 200 && p.status < 300;

/** La versión en corto (los 7 primeros caracteres de un sha). */
export const seoDeployVersionLabel = (v: string): string =>
  /^[0-9a-f]{12,}$/i.test(v) ? v.slice(0, 7) : v.slice(0, 40);

/**
 * Qué se pide: la portada, las páginas fijas que la web tiene que tener
 * (`/precios` y `/contacto` en una web de negocio; `/precios`,
 * `/funcionalidades` y `/blog` en la de la plataforma), un local y, hasta el
 * tope, lo primero del mapa del sitio. Sin repetir.
 */
export function seoDeployCheckPlan(input: {
  startUrl: string;
  scope: 'platform' | 'tenant';
  /** Rutas de las fichas de local (`/mislata`): se pide la primera. */
  facilityPaths?: readonly string[];
  /** Direcciones del mapa del sitio, en su orden. */
  sitemapUrls?: readonly string[];
  max?: number;
}): { url: string; role: SeoDeployPageRole }[] {
  const max = input.max ?? SEO_DEPLOY_CHECK_MAX_URLS;
  const origin = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i.exec(input.startUrl.trim())?.[1] ?? '';
  const base = input.startUrl.replace(/\/+$/, '');
  const out: { url: string; role: SeoDeployPageRole }[] = [];
  const seen = new Set<string>();
  const push = (url: string, role: SeoDeployPageRole) => {
    if (out.length >= max) return;
    const k = normalizeSeoUrl(url);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ url, role });
  };
  push(input.startUrl, 'home');
  const fixed =
    input.scope === 'tenant'
      ? ([
          ['/precios', 'prices'],
          ['/contacto', 'contact'],
        ] as const)
      : ([
          ['/precios', 'prices'],
          ['/funcionalidades', 'page'],
          ['/blog', 'page'],
        ] as const);
  for (const [path, role] of fixed) push(`${base}${path}`, role);
  const facility = (input.facilityPaths ?? []).find((p) => /^\/[^/]/.test(p));
  if (facility) push(`${base}${facility}`, 'facility');
  for (const u of input.sitemapUrls ?? []) {
    if (out.length >= max) break;
    // Solo direcciones del propio sitio.
    if (origin && hostOf(u) !== hostOf(origin)) continue;
    push(u, 'sitemap');
  }
  return out;
}

/**
 * Los problemas de una comprobación frente a la anterior. Sin comprobación
 * anterior (la primera), solo lo que siempre está mal: errores del servidor,
 * páginas que no responden, portada con «noindex» o que se va a otra web y
 * páginas del mapa del sitio que no son indexables.
 */
export function seoDeployCheckProblems(input: {
  current: SeoDeployCheckResult;
  previous: SeoDeployCheckResult | null;
  /** La web debe salir en Google (`decideWebIndexing`; en la plataforma, siempre). */
  siteIndexable: boolean;
  /** Hosts de la web (sin `www.`). */
  siteHosts: readonly string[];
}): SeoDeployProblem[] {
  const out: SeoDeployProblem[] = [];
  const hosts = new Set(input.siteHosts.map((h) => h.toLowerCase().replace(/^www\./, '')));
  const prev = new Map((input.previous?.pages ?? []).map((p) => [normalizeSeoUrl(p.url), p]));
  for (const p of input.current.pages) {
    const before = prev.get(normalizeSeoUrl(p.url)) ?? null;
    const home = p.role === 'home';
    const what = home ? 'La portada' : 'La página';
    if (p.status === null || blocked(p.status)) {
      out.push({
        kind: 'no_response',
        severity: home ? 'high' : 'medium',
        url: p.url,
        detail:
          p.status !== null
            ? `${what} responde ${p.status}: el servidor no deja leerla (cortafuegos o límite de peticiones).`
            : `${what} no responde${p.error ? ` (${p.error})` : ''}.`,
      });
      continue;
    }
    if (p.status >= 500) {
      out.push({
        kind: 'server_error',
        severity: 'high',
        url: p.url,
        detail: `${what} responde ${p.status} (error del servidor).`,
      });
      continue;
    }
    if (p.status >= 400) {
      // Un 404 de una página que antes funcionaba, que está en el mapa o es la portada.
      if (home || p.inSitemap || (before && ok(before))) {
        out.push({
          kind: 'became_error',
          severity: 'high',
          url: p.url,
          detail:
            before && ok(before)
              ? `${what} respondía ${before.status} y ahora responde ${p.status}.`
              : `${what} responde ${p.status}${p.inSitemap ? ' y está en el mapa del sitio' : ''}.`,
        });
      }
      continue;
    }
    if (p.status >= 300) {
      if (home && p.finalUrl && hosts.size > 0 && !hosts.has(hostOf(p.finalUrl))) {
        out.push({
          kind: 'home_redirect_out',
          severity: 'high',
          url: p.url,
          detail: `La portada redirige a ${p.finalUrl}, fuera de la web.`,
        });
      }
      continue;
    }
    if (!input.siteIndexable || !p.noindex || p.intended) continue;
    if (home) {
      out.push({
        kind: 'home_noindex',
        severity: 'high',
        url: p.url,
        detail: 'La portada lleva «noindex»: Google la quitará de los resultados.',
      });
    } else if (p.inSitemap || (before && ok(before) && !before.noindex)) {
      out.push({
        kind: 'became_noindex',
        severity: 'high',
        url: p.url,
        detail:
          before && ok(before) && !before.noindex
            ? 'Era indexable y ahora lleva «noindex».'
            : 'Lleva «noindex» y está en el mapa del sitio.',
      });
    }
  }
  // Mapa del sitio: lo que estaba y ya no (solo comparando dos mapas leídos enteros).
  const before = input.previous?.sitemap ?? null;
  const now = input.current.sitemap;
  if (input.siteIndexable && before?.found) {
    const origin = input.current.pages.find((p) => p.role === 'home')?.url ?? '';
    const sitemapUrl = `${origin.replace(/\/+$/, '')}/sitemap.xml`;
    if (!now.found) {
      out.push({
        kind: 'sitemap_lost',
        severity: 'high',
        url: sitemapUrl,
        detail: `El mapa del sitio tenía ${before.total} direcciones y ahora no se encuentra${now.error ? ` (${now.error})` : ''}.`,
      });
    } else if (before.complete && now.complete) {
      const current = new Set(now.keys);
      const gone = before.keys.filter((k) => !current.has(k));
      // Un mapa que llegó al tope de lo guardado no dice qué falta de lo que no se guardó.
      const comparable =
        before.keys.length < SEO_DEPLOY_CHECK_MAX_SITEMAP_KEYS &&
        now.keys.length < SEO_DEPLOY_CHECK_MAX_SITEMAP_KEYS;
      if (comparable && gone.length > 0) {
        out.push({
          kind: 'left_sitemap',
          severity: gone.length >= 10 || gone.length * 4 >= before.keys.length ? 'high' : 'medium',
          url: sitemapUrl,
          detail: `${gone.length} ${gone.length === 1 ? 'dirección ha desaparecido' : 'direcciones han desaparecido'} del mapa del sitio: ${gone
            .slice(0, 3)
            .map(pathOf)
            .join(', ')}${gone.length > 3 ? '…' : ''}.`,
          urls: gone.slice(0, 20),
        });
      }
    }
  }
  return out;
}

/**
 * La alerta de la última comprobación con problemas. Una por versión: la de
 * una versión anterior se resuelve sola cuando la nueva sale limpia.
 */
export function seoDeployCheckAlert(check: {
  id: string;
  version: string;
  finishedAt: string;
  problems: readonly SeoDeployProblem[];
}): SeoAlertCandidate | null {
  if (check.problems.length === 0) return null;
  const severity: SeoAlertSeverity = check.problems.some((p) => p.severity === 'high')
    ? 'high'
    : check.problems.some((p) => p.severity === 'medium')
      ? 'medium'
      : 'low';
  const n = check.problems.length;
  return {
    type: 'deploy_check',
    key: `deploy_check|${check.version}`,
    severity,
    title: `Tras el despliegue ${seoDeployVersionLabel(check.version)}, ${n} ${n === 1 ? 'problema' : 'problemas'} en la web`,
    message: check.problems
      .slice(0, 4)
      .map((p) => `${SEO_DEPLOY_PROBLEM_LABELS[p.kind]}: ${pathOf(p.url)} — ${p.detail}`)
      .join(' · '),
    data: {
      checkId: check.id,
      version: check.version,
      finishedAt: check.finishedAt,
      problems: check.problems.slice(0, 20),
    },
  };
}
