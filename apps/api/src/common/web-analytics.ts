import { type PublicWebAnalyticsDto } from '@storageos/shared';

import type { Prisma } from '@storageos/database';

/** Lo que hay que leer del negocio para saber qué mide su web. */
export const WEB_ANALYTICS_SELECT = {
  googleAnalyticsId: true,
  webAnalyticsEnabled: true,
  gtmContainerId: true,
  ga4ViaGtm: true,
  googleAdsId: true,
  webEcommerceEnabled: true,
  webAttributionEnabled: true,
  customDomain: true,
  customDomainVerifiedAt: true,
} satisfies Prisma.TenantSelect;

/** ID de GA4 que usa la web: ninguno con la analítica apagada. */
export function publicGa4Id(t: {
  googleAnalyticsId: string | null;
  webAnalyticsEnabled: boolean;
}): string | null {
  return t.webAnalyticsEnabled ? t.googleAnalyticsId : null;
}

/** Contenedor de GTM que puede cargar la web: solo con dominio propio activo. */
export function publicGtmId(t: {
  gtmContainerId: string | null;
  webAnalyticsEnabled: boolean;
  customDomain: string | null;
  customDomainVerifiedAt: Date | null;
}): string | null {
  return t.webAnalyticsEnabled && t.customDomain && t.customDomainVerifiedAt
    ? t.gtmContainerId
    : null;
}

export function publicWebAnalytics(
  t: Prisma.TenantGetPayload<{ select: typeof WEB_ANALYTICS_SELECT }>,
): PublicWebAnalyticsDto {
  const gtmContainerId = publicGtmId(t);
  return {
    gtmContainerId,
    ga4ViaGtm: !!gtmContainerId && t.ga4ViaGtm,
    googleAdsId: gtmContainerId ? t.googleAdsId : null,
    ecommerce: t.webEcommerceEnabled,
    attribution: t.webAttributionEnabled,
  };
}
