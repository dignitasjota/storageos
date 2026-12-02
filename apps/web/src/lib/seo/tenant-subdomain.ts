import { tenantWebUrl } from '@storageos/shared';

import { siteUrl } from '@/app/(public)/s/[slug]/site-url';

/**
 * Portada de la web de un negocio a partir de los datos públicos de su marca
 * (`tenantWebAddress`, shared): dominio propio verificado, subdominio listo
 * (también con el comodín) o `/s/<slug>`. La usa el logo del área de clientes,
 * que se ve en la plataforma o en su dominio y lleva a la web sin redirecciones.
 */
export function tenantWebHomeHref(brand: {
  tenantSlug: string;
  customDomain: string | null;
  subdomainReady?: boolean | undefined;
}): string {
  return tenantWebUrl(
    {
      slug: brand.tenantSlug,
      customDomain: brand.customDomain,
      subdomainReady: brand.subdomainReady === true,
      platformUrl: siteUrl(),
    },
    { kind: 'home' },
  ).href;
}
