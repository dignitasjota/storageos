import { TENANT_SUBDOMAIN_HEADER, tenantWebHostOf } from '@storageos/shared';
import { headers } from 'next/headers';

import { siteUrl } from '@/app/(public)/s/[slug]/site-url';

/**
 * ¿La página se pide por el subdominio `<slug>.<plataforma>` del negocio? El
 * middleware pone la cabecera. Solo lo llaman las páginas (servidor): los
 * componentes compartidos no pueden importar `next/headers`, así que reciben el
 * valor como parámetro (SEO web D4).
 */
export async function isTenantSubdomainRequest(): Promise<boolean> {
  try {
    return (await headers()).get(TENANT_SUBDOMAIN_HEADER) === '1';
  } catch {
    // Fuera de una petición (build, pruebas): no es un subdominio.
    return false;
  }
}

/**
 * Datos de la web de un negocio con el host por el que vive su web
 * (`tenantWebAddress`, shared): sin dominio propio, `customDomain` pasa a ser
 * su subdominio cuando está listo (lo dice el API, también con el comodín) o
 * cuando la petición ya llegó por él. Así los enlaces internos, canónicas,
 * `hreflang` y datos estructurados salen con `https://<slug>.<plataforma>/…`
 * en vez de `/s/<slug>/…`, que en ese caso redirige con un 308. Con dominio
 * propio, o sin subdominio listo en `trasteros.pro/s/<slug>`, no cambia nada.
 */
export async function withPublicHost<
  T extends { customDomain: string | null; subdomainReady?: boolean | undefined },
>(slug: string, data: T): Promise<T> {
  if (data.customDomain) return data;
  const ready = data.subdomainReady === true || (await isTenantSubdomainRequest());
  const host = tenantWebHostOf({
    slug,
    customDomain: null,
    subdomainReady: ready,
    platformUrl: siteUrl(),
  });
  return host ? { ...data, customDomain: host } : data;
}
