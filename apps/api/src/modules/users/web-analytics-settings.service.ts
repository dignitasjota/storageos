import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { type UpdateWebAnalyticsInput, type WebAnalyticsSettingsDto } from '@storageos/shared';

import { WEB_ANALYTICS_SELECT } from '../../common/web-analytics';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { TenantSettingsService } from './tenant-settings.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Prisma } from '@storageos/database';

/**
 * Configuración → Integraciones → Analítica y publicidad. Solo identificadores
 * públicos: la clave de Measurement Protocol va cifrada por el ajuste de marca.
 */
@Injectable()
export class WebAnalyticsSettingsService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly settings: TenantSettingsService,
    private readonly audit: AuditService,
  ) {}

  async get(tenantId: string): Promise<WebAnalyticsSettingsDto> {
    const [tenant, directAds] = await Promise.all([
      this.admin.tenant.findFirst({
        where: { id: tenantId, deletedAt: null },
        select: WEB_ANALYTICS_SELECT,
      }),
      this.admin.googleAdsSettings.count({
        where: { tenantId, enabled: true, conversionActionId: { not: null } },
      }),
    ]);
    if (!tenant) throw new NotFoundException('Tenant no encontrado');
    return {
      enabled: tenant.webAnalyticsEnabled,
      googleAnalyticsId: tenant.googleAnalyticsId,
      gtmContainerId: tenant.gtmContainerId,
      ga4ViaGtm: tenant.ga4ViaGtm,
      googleAdsId: tenant.googleAdsId,
      ecommerce: tenant.webEcommerceEnabled,
      attribution: tenant.webAttributionEnabled,
      customDomain: tenant.customDomainVerifiedAt ? tenant.customDomain : null,
      directAdsConversions: directAds > 0,
    };
  }

  async update(args: {
    tenantId: string;
    actorUserId: string;
    input: UpdateWebAnalyticsInput;
    meta: RequestMeta;
  }): Promise<WebAnalyticsSettingsDto> {
    const { tenantId, input } = args;
    const current = await this.get(tenantId);
    const gtm =
      input.gtmContainerId === undefined ? current.gtmContainerId : input.gtmContainerId || null;
    const ga4 =
      input.googleAnalyticsId === undefined
        ? current.googleAnalyticsId
        : input.googleAnalyticsId || null;
    if (input.ga4ViaGtm && (!gtm || !ga4)) {
      throw new BadRequestException({
        code: 'gtm_and_ga4_required',
        message:
          'Para que Google Analytics vaya por Google Tag Manager hacen falta los dos identificadores.',
      });
    }
    // Con sus mismas comprobaciones (no puede ser el de la plataforma).
    if (input.googleAnalyticsId !== undefined) {
      await this.settings.updateBranding({
        tenantId,
        actorUserId: args.actorUserId,
        input: { googleAnalyticsId: input.googleAnalyticsId },
        meta: args.meta,
      });
    }
    const data: Prisma.TenantUpdateInput = {};
    if (input.enabled !== undefined) data.webAnalyticsEnabled = input.enabled;
    if (input.gtmContainerId !== undefined) data.gtmContainerId = gtm;
    if (input.googleAdsId !== undefined) data.googleAdsId = input.googleAdsId || null;
    if (input.ecommerce !== undefined) data.webEcommerceEnabled = input.ecommerce;
    if (input.attribution !== undefined) data.webAttributionEnabled = input.attribution;
    // Sin contenedor o sin ID, GA4 vuelve a ir directo: nunca se queda sin medir.
    const viaGtm = (input.ga4ViaGtm ?? current.ga4ViaGtm) && !!gtm && !!ga4;
    if (viaGtm !== current.ga4ViaGtm) data.ga4ViaGtm = viaGtm;
    if (Object.keys(data).length > 0) {
      await this.admin.tenant.update({ where: { id: tenantId }, data });
      await this.audit.write({
        tenantId,
        userId: args.actorUserId,
        action: 'tenant.web_analytics_changed',
        entityType: 'Tenant',
        entityId: tenantId,
        changes: data as Prisma.InputJsonValue,
        ipAddress: args.meta.ipAddress ?? null,
        userAgent: args.meta.userAgent ?? null,
      });
    }
    return this.get(tenantId);
  }
}
