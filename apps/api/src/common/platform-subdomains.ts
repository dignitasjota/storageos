import { subdomainIsReady } from '@storageos/shared';

import { TtlCache } from './cache/ttl-cache';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/**
 * Ajuste global «Subdominios comodín activos» (`docs/DEPLOYMENT.md §239`). Se lee
 * en cada `resolve-subdomain`, vuelta de pago y legales: se guarda 30 s por
 * proceso (0 en tests). Al cambiarlo desde el panel se vacía en ese proceso; en
 * otra réplica tarda como mucho esos 30 s (y el middleware del web, sus 60 s).
 */
const cache = new TtlCache<boolean>(process.env.NODE_ENV === 'test' ? 0 : 30_000);

export function wildcardSubdomainsActive(admin: PrismaAdminService): Promise<boolean> {
  return cache.get('wildcard', async () => {
    const row = await admin.platformSubdomainSettings.findFirst({
      select: { wildcardEnabled: true },
    });
    return row?.wildcardEnabled === true;
  });
}

/** Tras cambiar el ajuste: la siguiente lectura va a la base de datos. */
export function forgetWildcardSubdomains(): void {
  cache.clear();
}

/**
 * ¿Está listo el subdominio de este negocio? Comodín activo o marcado «Hecho»
 * (`subdomain_ready_at`). Para cualquier dirección pública del negocio.
 */
export async function tenantSubdomainReady(
  admin: PrismaAdminService,
  tenant: { subdomainReadyAt: Date | null },
): Promise<boolean> {
  if (tenant.subdomainReadyAt) return true;
  return subdomainIsReady({
    readyAt: null,
    wildcard: await wildcardSubdomainsActive(admin),
  });
}

/**
 * El negocio con el ajuste del comodín puesto (`wildcardSubdomains`), para
 * pasarlo a `tenantPublicUrl`/`tenantWebSite`/`tenantBookingUrl`.
 */
export async function withWildcardSubdomains<T extends object>(
  admin: PrismaAdminService,
  tenant: T,
): Promise<T & { wildcardSubdomains: boolean }> {
  return { ...tenant, wildcardSubdomains: await wildcardSubdomainsActive(admin) };
}
