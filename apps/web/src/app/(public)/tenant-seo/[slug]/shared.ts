import { headers } from 'next/headers';

import type { PublicLandingDto, PublicSitemapEntryDto } from '@storageos/shared';

import { SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

/**
 * Datos del sitemap de un tenant con dominio propio verificado, o null. Solo
 * se sirven en su dominio: el middleware reescribe `/robots.txt` y
 * `/sitemap.xml` a estas rutas y pone la cabecera con el slug.
 */
export async function tenantSeoEntry(slug: string): Promise<PublicSitemapEntryDto | null> {
  if ((await headers()).get('x-storageos-tenant-slug') !== slug) return null;
  try {
    const res = await fetch(`${SERVER_API_URL}/public/landing/sitemap`, {
      headers: internalApiHeaders(),
      next: { revalidate: 3600 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { entries: PublicSitemapEntryDto[] };
    const entry = data.entries.find((e) => e.tenantSlug === slug);
    return entry?.customDomain ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Datos de la portada del negocio para el sitemap (qué páginas de zona llevan
 * texto propio en español y, por tanto, no tienen versión inglesa: D6). Null
 * si no se pueden cargar: entonces las zonas van sin versión inglesa.
 */
export async function tenantSeoLanding(slug: string): Promise<PublicLandingDto | null> {
  try {
    const res = await fetch(`${SERVER_API_URL}/public/landing/${encodeURIComponent(slug)}`, {
      headers: internalApiHeaders(),
      next: { revalidate: 60 },
    });
    return res.ok ? ((await res.json()) as PublicLandingDto) : null;
  } catch {
    return null;
  }
}
