import { tenantHasFeature } from './tenant-features';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/** AAD de la clave de Measurement Protocol de trasteros.pro. */
export const PLATFORM_GA4_MP_AAD = 'platform-ga4-mp';

/**
 * ¿Manda el servidor el primer pago de este negocio a su GA4? Hace falta el ID
 * de medición, la clave de Measurement Protocol, Web Premium y tener encendidos
 * la analítica y el comercio electrónico. Con esto activo,
 * la vuelta del pago y la firma no mandan `purchase` desde el
 * navegador (no se cuenta dos veces); sin ello, todo sigue como antes.
 */
export async function tenantServerConversionActive(
  admin: PrismaAdminService,
  tenant: {
    id: string;
    googleAnalyticsId: string | null;
    ga4ApiSecretEncrypted: string | null;
    webAnalyticsEnabled: boolean;
    webEcommerceEnabled: boolean;
  },
): Promise<boolean> {
  if (!tenant.googleAnalyticsId || !tenant.ga4ApiSecretEncrypted) return false;
  if (!tenant.webAnalyticsEnabled || !tenant.webEcommerceEnabled) return false;
  return tenantHasFeature(admin, tenant.id, 'web_premium');
}

/** ¿Manda el servidor `sign_up` y `email_verified` al GA4 de trasteros.pro? */
export function platformServerEventsActive(
  row: { seo: unknown; ga4ApiSecretEncrypted: string | null } | null | undefined,
): boolean {
  const id = (row?.seo as { ga4MeasurementId?: string } | null | undefined)?.ga4MeasurementId;
  return !!id && !!row?.ga4ApiSecretEncrypted;
}
