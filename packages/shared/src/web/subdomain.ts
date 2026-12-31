import { z } from 'zod';

import type { WebIndexingStatus } from './indexing';

/**
 * Subdominios de la plataforma para la web de cada negocio (SEO web fase 1,
 * decisión D4 de `docs/SEO_WEBS_PLAN.md`).
 *
 * - `<slug>.<plataforma>` es la entrada de cada negocio. No se indexa (noindex
 *   en la cabecera y en la metaetiqueta) y no entra en ningún sitemap.
 * - Un negocio con dominio propio verificado: su subdominio redirige 308 al
 *   dominio propio (misma ruta y query). Ese es el indexable.
 * - `trasteros.pro/s/<slug>/…` redirige 308 al mismo sitio (dominio propio o
 *   subdominio), con la misma ruta.
 *
 * Todo lo que decide esto vive aquí: el middleware del web, la API (resolución)
 * y la validación de identificadores usan las mismas funciones.
 */

/**
 * Identificadores que un negocio NO puede tomar: son nombres de servicios
 * nuestros y el sistema no sirve esos subdominios como negocios.
 */
export const RESERVED_TENANT_SLUGS = [
  'api',
  'www',
  'app',
  'mail',
  'admin',
  'web',
  'static',
  'cdn',
  'files',
  'smtp',
  'ns',
  'ftp',
  'status',
  'docs',
  'help',
  'support',
  'staging',
  'api-staging',
  'files-staging',
  'mail-staging',
  'dev',
  'test',
  'demo',
] as const;

const RESERVED = new Set<string>(RESERVED_TENANT_SLUGS);

/** Mismas reglas que el identificador de un negocio (`RegisterSchema`). */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export function isReservedTenantSlug(slug: string): boolean {
  return RESERVED.has(slug.trim().toLowerCase());
}

/** Mensaje claro para el error de un identificador reservado. */
export const RESERVED_TENANT_SLUG_MESSAGE =
  'Ese identificador está reservado para la plataforma. Elige otro.';

/** Cabecera que pone el middleware cuando la petición llega por un subdominio. */
export const TENANT_SUBDOMAIN_HEADER = 'x-storageos-subdomain';

/** Un subdominio nunca se indexa (decisión D4). */
export const TENANT_SUBDOMAIN_ROBOTS = 'noindex, nofollow';

/** Nombre del host sin puerto y en minúsculas (`localhost:3000` → `localhost`). */
export function hostNameOf(host: string): string {
  return (host.trim().toLowerCase().split(':')[0] ?? '').replace(/\.$/, '');
}

/**
 * Identificador del negocio si `host` es `<slug>.<raíz de la plataforma>`, o
 * null: el host de la plataforma, un dominio ajeno, varios niveles
 * (`a.b.trasteros.pro`) o un identificador reservado (`api.trasteros.pro`).
 * `platformHost` puede llevar puerto (en desarrollo, `localhost:3000`).
 */
export function tenantSubdomainOf(host: string, platformHost: string): string | null {
  const name = hostNameOf(host);
  const root = hostNameOf(platformHost);
  if (!name || !root || name === root) return null;
  const suffix = `.${root}`;
  if (!name.endsWith(suffix)) return null;
  const label = name.slice(0, -suffix.length);
  if (!label || label.includes('.') || !SLUG_RE.test(label)) return null;
  if (RESERVED.has(label)) return null;
  return label;
}

/**
 * Resto de la ruta de un `/s/<slug>…` (`/s/guardalo/aviso-legal` → `/aviso-legal`,
 * `/s/guardalo` → `/`), o null si la ruta no es de ese negocio. Quita la barra
 * final, salvo en la raíz, y junta las barras repetidas.
 */
export function legacySiteRest(pathname: string, slug: string): string | null {
  const prefix = `/s/${slug}`;
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
  // Barras repetidas (y `\`, que el navegador trata como `/`) se juntan en una:
  // `/s/garcia//evil.example` no puede acabar en un 308 a `//evil.example`, que
  // el navegador leería como otro host.
  const rest = pathname
    .slice(prefix.length)
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '');
  return rest === '' ? '/' : rest;
}

export interface TenantWebTarget {
  /** Host al que redirigir: el dominio propio o `<slug>.<plataforma>`. */
  host: string;
  /** Ruta con su query (sin el host). */
  path: string;
}

/**
 * Destino del 308 de `/s/<slug>…` en la plataforma: el dominio propio verificado
 * (si lo hay) o el subdominio del negocio, con la misma ruta y query. Null si la
 * ruta no es de ese `/s/<slug>`.
 */
export function legacySiteTarget(input: {
  pathname: string;
  search: string;
  slug: string;
  customDomain: string | null;
  platformHost: string;
}): TenantWebTarget | null {
  const rest = legacySiteRest(input.pathname, input.slug);
  if (rest === null) return null;
  const host = input.customDomain ?? `${input.slug}.${input.platformHost}`;
  return { host, path: `${rest}${input.search}` };
}

/** Destino del 308 de un subdominio con dominio propio: misma ruta y query. */
export function subdomainRedirectTarget(input: {
  customDomain: string;
  pathname: string;
  search: string;
}): TenantWebTarget {
  return { host: input.customDomain, path: `${input.pathname}${input.search}` };
}

/** Respuesta de la API a «¿qué hago con este subdominio?». */
export interface ResolveSubdomainDto {
  /** Existe un negocio con ese identificador (y no es reservado). */
  found: boolean;
  tenantSlug: string | null;
  /** Dominio propio verificado al que redirige el subdominio (308), o null. */
  redirectHost: string | null;
  /** La web se sirve en el subdominio (publicada y el negocio no está de baja). */
  serves: boolean;
  /**
   * El subdominio está configurado (Proxy Host y certificado): `subdomain_ready_at`
   * no nulo. Hasta entonces `trasteros.pro/s/<slug>` no redirige a él y sigue
   * sirviendo la web (un 308 a un subdominio sin certificado rompería la web).
   */
  ready: boolean;
  /**
   * Locales cuya ficha sustituye la página de su ciudad (único local de la
   * ciudad o D1): `publicSlug` → `trasteros-en-<ciudad>`. Para redirigir en un
   * solo salto a la página final. Un API anterior no lo manda: `{}`.
   */
  replacedFacilities?: Record<string, string>;
}

export const RESOLVE_SUBDOMAIN_NOT_FOUND: ResolveSubdomainDto = {
  found: false,
  tenantSlug: null,
  redirectHost: null,
  serves: false,
  ready: false,
  replacedFacilities: {},
};

/**
 * Ruta de la web de un negocio con la ficha de un local cambiada por la página
 * de su ciudad cuando esta la sustituye (`/mislata` → `/trasteros-en-mislata`,
 * también en `/l/<idioma>/…`). El resto, igual. Lo usa el middleware para
 * redirigir de una vez a la página final.
 */
export function replacedFacilityPath(
  path: string,
  replaced: Record<string, string> | undefined,
): string {
  if (!replaced) return path;
  const parts = path.split('/').filter(Boolean);
  const localeParts = parts[0] === 'l' && parts.length === 3 ? 2 : 0;
  if (parts.length !== localeParts + 1) return path;
  const target = Object.prototype.hasOwnProperty.call(replaced, parts[localeParts]!)
    ? replaced[parts[localeParts]!]
    : undefined;
  if (!target) return path;
  return `/${[...parts.slice(0, localeParts), target].join('/')}`;
}

/** Dato de la lista del panel admin: un subdominio que falta por configurar. */
export interface AdminTenantSubdomainDto {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  status: WebIndexingStatus;
  /** Subdominio completo (`garcia.trasteros.pro`). */
  host: string;
  /** Dominio propio verificado (el subdominio redirige a él), o null. */
  redirectHost: string | null;
  /** Cuándo se marcó como configurado; null = pendiente. */
  readyAt: string | null;
}

/** Resultado de comprobar un subdominio desde el panel. */
export interface AdminSubdomainCheckDto {
  host: string;
  /** El subdominio responde con HTTP (y no con un 5xx). */
  ok: boolean;
  status: number | null;
  detail: string;
}

export const SetSubdomainReadySchema = z.object({
  ready: z.boolean(),
});
export type SetSubdomainReadyInput = z.infer<typeof SetSubdomainReadySchema>;

/**
 * ¿El subdominio `<slug>.<plataforma>` de un negocio está listo (Proxy Host y
 * certificado)? Con los subdominios comodín activos (un solo certificado
 * `*.<plataforma>` y un Proxy Host comodín, `docs/DEPLOYMENT.md §239`), todos
 * lo están; si no, solo los marcados «Hecho» en el panel admin
 * (`subdomain_ready_at`). Es la única regla: la usan `resolve-subdomain`, la
 * vuelta de los pagos, los legales y cualquier dirección pública del negocio.
 */
export function subdomainIsReady(input: {
  readyAt: Date | string | null | undefined;
  wildcard: boolean | null | undefined;
}): boolean {
  return input.wildcard === true || (input.readyAt !== null && input.readyAt !== undefined);
}

/**
 * Prefijo de los subdominios inventados con que se prueba el comodín
 * (`check-<aleatorio>.<plataforma>`). Ningún negocio tiene ese identificador:
 * la web responde su 404 neutral con `noindex`, que es justo lo que se busca.
 */
export const WILDCARD_CHECK_PREFIX = 'check-';

/** Última comprobación del comodín hecha desde el panel. */
export interface WildcardCheckResultDto {
  /** Subdominio inventado que se pidió (`check-3f9a….trasteros.pro`). */
  host: string;
  /** Respondió nuestra web (TLS válido y su 404 con `noindex`). */
  ok: boolean;
  status: number | null;
  detail: string;
  checkedAt: string;
}

/** Ajuste global «Subdominios comodín activos» (panel admin, solo superadmin). */
export interface AdminSubdomainSettingsDto {
  wildcardEnabled: boolean;
  /** Cuándo se activó por última vez; null si nunca o si está desactivado. */
  wildcardEnabledAt: string | null;
  updatedAt: string;
  /** Raíz de la plataforma (`trasteros.pro`), para el texto del panel. */
  platformHost: string;
  lastCheck: WildcardCheckResultDto | null;
}

export const UpdateSubdomainSettingsSchema = z.object({
  wildcardEnabled: z.boolean(),
});
export type UpdateSubdomainSettingsInput = z.infer<typeof UpdateSubdomainSettingsSchema>;
