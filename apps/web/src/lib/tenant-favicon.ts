import type { PublicTenantBrandDto } from '@storageos/shared';
import type { Metadata } from 'next';

import { iconVersion, tenantIconPath } from '@/lib/portal/tenant-app';
import { ApiUnavailableError, SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

const API_URL = SERVER_API_URL;

/**
 * Marca de la web pública de un tenant (favicon, nombre) para sus metadatos.
 */
async function fetchBrand(slug: string): Promise<PublicTenantBrandDto | null> {
  try {
    const res = await fetch(`${API_URL}/public/landing/brand/${encodeURIComponent(slug)}`, {
      headers: internalApiHeaders(),
      next: { revalidate: 60 },
    });
    return res.ok ? ((await res.json()) as PublicTenantBrandDto) : null;
  } catch {
    return null;
  }
}

/**
 * Marca del negocio en los metadatos de todas las páginas de su web: el favicon
 * que subió o, sin él, el icono con su logo o sus iniciales (el de su app del
 * área de clientes), nunca el de TrasterOS; y su nombre como autor y
 * aplicación (si no, se heredan los de TrasterOS del layout raíz).
 */
export async function tenantIconsMetadata(slug: string): Promise<Metadata> {
  const brand = await fetchBrand(slug);
  if (!brand) return {};
  const owner = {
    applicationName: brand.tenantName,
    authors: [{ name: brand.tenantName }],
    creator: brand.tenantName,
    publisher: brand.tenantName,
  };
  if (!brand.faviconUrl) {
    const version = iconVersion(brand);
    return {
      ...owner,
      icons: {
        icon: [{ url: tenantIconPath(slug, 192, false, version), type: 'image/png' }],
        shortcut: [{ url: tenantIconPath(slug, 192, false, version), type: 'image/png' }],
        apple: [{ url: tenantIconPath(slug, 180, false, version) }],
      },
    };
  }
  const type = brand.faviconUrl.endsWith('.ico') ? 'image/x-icon' : 'image/png';
  return {
    ...owner,
    icons: {
      icon: [{ url: brand.faviconUrl, type }],
      shortcut: [{ url: brand.faviconUrl, type }],
      apple: [{ url: brand.faviconUrl }],
    },
  };
}

/**
 * Marca para decidir la indexación. A diferencia de `fetchBrand`, distingue «no
 * existe» (null) de «el API no responde» (lanza `ApiUnavailableError`): sin la
 * decisión del negocio no se puede saber si la página se indexa, y no se debe
 * adivinar (una demostración o un negocio en «No indexar» saldrían indexables).
 */
async function fetchBrandForIndexing(slug: string): Promise<PublicTenantBrandDto | null> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/public/landing/brand/${encodeURIComponent(slug)}`, {
      headers: internalApiHeaders(),
      next: { revalidate: 60 },
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return (await res.json()) as PublicTenantBrandDto;
}

/** `robots` de una página de la web de un negocio. */
export interface TenantRobots {
  index: boolean;
  follow: boolean;
  googleBot?: { index: boolean; follow: boolean; 'max-image-preview': 'large' };
}

/** `robots` de las páginas indexables: imagen grande en los resultados (como el layout raíz). */
const INDEXABLE_ROBOTS: TenantRobots = {
  index: true,
  follow: true,
  googleBot: { index: true, follow: true, 'max-image-preview': 'large' },
};

/**
 * `robots` de una página de la web de un tenant, según la decisión de
 * indexación del negocio (`decideWebIndexing`, que llega como `noindex`). Si el
 * API no responde, la página da error (5xx) en vez de salir con un `robots`
 * adivinado.
 */
export async function tenantRobots(
  slug: string,
  indexable = true,
  /** Petición por el subdominio `<slug>.<plataforma>`: nunca se indexa (SEO web D4). */
  subdomain = false,
): Promise<TenantRobots> {
  if (subdomain) return { index: false, follow: false };
  const brand = await fetchBrandForIndexing(slug);
  if (!brand || brand.noindex) return { index: false, follow: false };
  return indexable ? INDEXABLE_ROBOTS : { index: false, follow: true };
}
