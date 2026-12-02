import type { PublicTenantBrandDto } from '@storageos/shared';
import type { Metadata } from 'next';

import { iconVersion, tenantIconPath } from '@/lib/portal/tenant-app';
import { SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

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
 * `robots` de una página de la web de un tenant. La cuenta de demostración no
 * es un negocio real: sus páginas nunca se indexan.
 */
export async function tenantRobots(
  slug: string,
  indexable = true,
  /** Petición por el subdominio `<slug>.<plataforma>`: nunca se indexa (SEO web D4). */
  subdomain = false,
): Promise<{ index: boolean; follow: boolean }> {
  if (subdomain) return { index: false, follow: false };
  const brand = await fetchBrand(slug);
  if (brand?.noindex) return { index: false, follow: false };
  return { index: indexable, follow: true };
}
