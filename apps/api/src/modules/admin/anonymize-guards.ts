import {
  ANONYMIZE_EXPORT_MAX_AGE_DAYS,
  DEMO_TENANT_TAG,
  type AdminAnonymizePreviewDto,
} from '@storageos/shared';

import type { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * Tenants que no se anonimizan desde el panel: el negocio propio (emite las
 * facturas de suscripción de todos) y las cuentas de demostración.
 */
export async function anonymizeBlock(
  admin: PrismaAdminService,
  tenant: { id: string; tags: string[] },
): Promise<AdminAnonymizePreviewDto['blocked']> {
  const own = await admin.platformBillingSettings.findFirst({
    where: { ownTenantId: tenant.id },
    select: { id: true },
  });
  if (own) {
    return {
      code: 'own_tenant',
      message:
        'Es el negocio propio de la plataforma (emite las facturas de suscripción): no se puede anonimizar.',
    };
  }
  if (tenant.tags.includes(DEMO_TENANT_TAG)) {
    return {
      code: 'demo_tenant',
      message: `Es una cuenta de demostración: no se puede anonimizar mientras tenga la etiqueta «${DEMO_TENANT_TAG}».`,
    };
  }
  return null;
}

/** Cuándo se terminó la última exportación reciente de sus datos, o null. */
export async function recentExportAt(
  admin: PrismaAdminService,
  tenantId: string,
  now = new Date(),
): Promise<Date | null> {
  const since = new Date(now.getTime() - ANONYMIZE_EXPORT_MAX_AGE_DAYS * 86_400_000);
  const row = await admin.tenantDataExport.findFirst({
    where: { tenantId, status: 'done', finishedAt: { gte: since } },
    orderBy: { finishedAt: 'desc' },
    select: { finishedAt: true },
  });
  return row?.finishedAt ?? null;
}
