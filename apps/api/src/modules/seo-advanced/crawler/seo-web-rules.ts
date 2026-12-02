import {
  DEMO_TENANT_TAG,
  SUSPENSION_WEB_OFFLINE_DAYS,
  decideWebIndexing,
  suspensionDays,
  type WebIndexingMode,
  type WebIndexingReason,
} from '@storageos/shared';

import { tenantReadiness, webPublished } from '../../../common/tenant-readiness';
import { PrismaAdminService } from '../../database/prisma-admin.service';

/** Por qué la web entera no se indexa, en palabras (de `decideWebIndexing`). */
const REASON_TEXT: Partial<Record<WebIndexingReason, string>> = {
  off: 'TrasterOS ha marcado la web del negocio como no indexable',
  not_published: 'la web del negocio aún no está publicada',
  demo: 'es la cuenta de demostración',
  cancelled: 'el negocio está dado de baja',
  suspended_offline: `el negocio lleva suspendido ${SUSPENSION_WEB_OFFLINE_DAYS} días o más`,
};

/** Host sin `www.` ni puerto, en minúsculas. */
export function bareHost(urlOrHost: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(urlOrHost.trim());
  return (m?.[1] ?? urlOrHost)
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
}

/**
 * ¿La web del negocio debe salir en Google? La misma decisión que el sitemap y
 * las páginas (`decideWebIndexing`). Null si no hay negocio (la plataforma).
 */
export async function tenantWebIndexing(
  admin: PrismaAdminService,
  tenantId: string,
): Promise<{ indexable: boolean; reason: WebIndexingReason } | null> {
  const tenant = await admin.tenant.findUnique({
    where: { id: tenantId },
    select: {
      status: true,
      tags: true,
      webIndexing: true,
      canceledAt: true,
      updatedAt: true,
      deletedAt: true,
    },
  });
  if (!tenant) return null;
  const readiness = await tenantReadiness(admin, tenantId);
  const decision = decideWebIndexing({
    webPublished: webPublished(readiness) && !tenant.deletedAt,
    status: tenant.status,
    isDemo: tenant.tags.includes(DEMO_TENANT_TAG),
    suspendedDays:
      tenant.status === 'suspended' ? suspensionDays(tenant.canceledAt ?? tenant.updatedAt) : null,
    mode: tenant.webIndexing as WebIndexingMode,
  });
  return { indexable: decision.indexable, reason: decision.reason };
}

/**
 * Por qué la web entera del proyecto lleva «noindex» a propósito, o null: el
 * negocio no es indexable por su decisión (D3), o el sitio es un subdominio de
 * la plataforma (`<negocio>.trasteros.pro`, siempre `noindex`: D4).
 */
export async function seoSiteNoindexReason(
  admin: PrismaAdminService,
  project: { tenantId: string | null },
  siteHost: string,
  platformHosts: readonly string[],
): Promise<string | null> {
  const host = bareHost(siteHost);
  for (const p of platformHosts.map(bareHost).filter(Boolean)) {
    if (host !== p && host.endsWith(`.${p}`)) {
      return 'los subdominios de la plataforma no se indexan nunca; la web del negocio sale en Google con su dominio propio (D4)';
    }
  }
  if (!project.tenantId) return null;
  const decision = await tenantWebIndexing(admin, project.tenantId);
  if (!decision || decision.indexable) return null;
  return REASON_TEXT[decision.reason] ?? 'la web del negocio está marcada como no indexable';
}
