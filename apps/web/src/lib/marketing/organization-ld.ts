import {
  VERIFACTU_PRODUCER,
  VERIFACTU_PRODUCER_ADDRESS,
  type PlatformWebsiteDto,
} from '@storageos/shared';

import { ORGANIZATION_ID, SITE_URL, WEBSITE_ID } from '@/lib/marketing/site';
import { fetchPlatformWebsite } from '@/lib/platform-website';

/**
 * Nodo `Organization` de TrasterOS (schema.org) con los datos del panel admin:
 * nombre, razón social y dirección (Facturación SaaS o pie de la web),
 * contacto y redes. Sin dato, sin campo; salvo la razón social, el NIF y la
 * dirección, que si faltan en el panel son los de la empresa de la declaración
 * responsable de Veri*Factu (públicos).
 *
 * Va en el grafo de CADA página que lo cita (`author`, `publisher`): Google no
 * resuelve referencias `@id` a nodos de otra página, así que una entrada del
 * blog que solo dijera `{"@id": "…/#organization"}` quedaba sin autor ni editor.
 */
export function platformOrganizationNode(
  website: Pick<PlatformWebsiteDto, 'seo' | 'footer' | 'organization'>,
): Record<string, unknown> {
  const { seo, footer, organization: legal } = website;
  const sameAs = Object.values(footer.social).filter((u) => u);
  const address = legal?.streetAddress
    ? {
        '@type': 'PostalAddress',
        streetAddress: legal.streetAddress,
        ...(legal.postalCode ? { postalCode: legal.postalCode } : {}),
        ...(legal.locality ? { addressLocality: legal.locality } : {}),
        addressCountry: legal.country,
      }
    : footer.address
      ? { '@type': 'PostalAddress', streetAddress: footer.address, addressCountry: 'ES' }
      : // Sin dirección en el panel, la de la empresa que ya publica la
        // declaración responsable de Veri*Factu: es pública y es la real.
        { '@type': 'PostalAddress', ...VERIFACTU_PRODUCER_ADDRESS };
  return {
    '@type': 'Organization',
    '@id': ORGANIZATION_ID,
    name: seo.organizationName || 'TrasterOS',
    legalName: legal?.legalName || VERIFACTU_PRODUCER.name,
    // El NIF de la empresa, el mismo de la declaración responsable pública.
    taxID: VERIFACTU_PRODUCER.taxId,
    url: SITE_URL,
    logo: `${SITE_URL}/icon-512.png`,
    description:
      'TrasterOS es un software en la nube para la gestión integral de negocios de self-storage, trasteros y alquileres en España.',
    ...(sameAs.length ? { sameAs } : {}),
    ...(footer.email || footer.phone
      ? {
          contactPoint: {
            '@type': 'ContactPoint',
            contactType: 'customer support',
            areaServed: 'ES',
            availableLanguage: ['es'],
            ...(footer.email ? { email: footer.email } : {}),
            ...(footer.phone ? { telephone: footer.phone } : {}),
          },
        }
      : {}),
    ...(address ? { address } : {}),
  };
}

/** Nodo `WebSite` de trasteros.pro (lo citan `isPartOf` de las páginas). */
export function platformWebsiteNode(): Record<string, unknown> {
  return {
    '@type': 'WebSite',
    '@id': WEBSITE_ID,
    name: 'TrasterOS',
    url: SITE_URL,
    inLanguage: 'es-ES',
    publisher: { '@id': ORGANIZATION_ID },
  };
}

/** Los dos nodos comunes (empresa y sitio), con los datos del panel. */
export async function platformCoreLd(): Promise<Record<string, unknown>[]> {
  const website = await fetchPlatformWebsite();
  return [platformOrganizationNode(website), platformWebsiteNode()];
}
