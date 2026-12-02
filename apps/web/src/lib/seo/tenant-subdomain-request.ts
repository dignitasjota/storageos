import { TENANT_SUBDOMAIN_HEADER } from '@storageos/shared';
import { headers } from 'next/headers';

import { tenantSubdomainHost } from './tenant-subdomain';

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
 * Datos de la web de un negocio con el host por el que se está viendo: en su
 * subdominio (sin dominio propio), `customDomain` pasa a ser ese subdominio.
 * Así los enlaces internos, canónicas, `hreflang` y datos estructurados salen
 * con `https://<slug>.<plataforma>/…` en vez de `/s/<slug>/…`, que en el
 * subdominio redirige con un 308 en cada clic (y el menú no bajaba a la
 * sección: comparaba `/s/<slug>` con `/`). En `trasteros.pro/s/<slug>` y en el
 * dominio propio no cambia nada.
 */
export async function withSubdomainHost<T extends { customDomain: string | null }>(
  slug: string,
  data: T,
): Promise<T> {
  if (data.customDomain || !(await isTenantSubdomainRequest())) return data;
  return { ...data, customDomain: tenantSubdomainHost(slug) };
}
