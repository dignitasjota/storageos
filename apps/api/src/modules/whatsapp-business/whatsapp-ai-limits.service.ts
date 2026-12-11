import { Injectable } from '@nestjs/common';
import {
  type AiReplyPackDto,
  effectiveAiMonthlyLimit,
  parseAiPlanLimits,
  type WhatsappAiMode,
} from '@storageos/shared';

import { findPack, packExtraByTenant } from '../../common/ai-reply-packs';
import { tenantHasFeature } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';

/** Respuestas al mes por tenant si aún no hay ajustes guardados. */
const DEFAULT_REPLY_LIMIT = 300;

/** Límite de respuestas con la IA de la plataforma de un negocio. */
export interface WhatsappReplyLimit {
  /** El que se le aplica, con sus paquetes: 0 = bloqueado, null = sin tope. */
  limit: number | null;
  /** Lo que suman sus paquetes contratados y sin suspender. */
  extra: number;
  /** De dónde sale la base: su límite propio, el de su plan o el general. */
  source: 'tenant' | 'plan' | 'general';
  mode: WhatsappAiMode;
  planSlug: string | null;
}

/**
 * Único sitio donde se calcula cuántas respuestas al mes puede dar la IA de
 * WhatsApp de la plataforma a un negocio: lo usan el asistente al decidir si
 * responde, sus avisos del 80 % y del 100 %, la tarjeta del negocio, su ficha
 * en el panel admin y la lista de negocios.
 *
 * Límite = (el propio del negocio, o el de su plan, o el general) + lo que
 * suman sus paquetes activos × cantidad (`effectiveAiMonthlyLimit`): vacío =
 * sin tope (los paquetes no cambian nada), 0 = bloqueado salvo lo que haya
 * comprado en paquetes.
 */
@Injectable()
export class WhatsappAiLimitsService {
  constructor(private readonly admin: PrismaAdminService) {}

  /** Límite general y por plan de la IA de WhatsApp de la plataforma. */
  private async platform(): Promise<{
    general: number | null;
    planLimits: Record<string, number>;
  }> {
    const row = await this.admin.platformWhatsappAiSettings.findFirst({
      select: { monthlyReplyLimit: true, planLimits: true },
    });
    return {
      general: row ? row.monthlyReplyLimit : DEFAULT_REPLY_LIMIT,
      planLimits: parseAiPlanLimits(row?.planLimits),
    };
  }

  async forTenants(tenantIds: string[]): Promise<Map<string, WhatsappReplyLimit>> {
    if (tenantIds.length === 0) return new Map();
    const [platform, tenants, extras] = await Promise.all([
      this.platform(),
      this.admin.tenant.findMany({
        where: { id: { in: tenantIds } },
        select: {
          id: true,
          whatsappAiMode: true,
          whatsappAiMonthlyLimit: true,
          subscription: { select: { plan: { select: { slug: true } } } },
        },
      }),
      packExtraByTenant(this.admin, 'whatsapp', tenantIds),
    ]);
    const result = new Map<string, WhatsappReplyLimit>();
    for (const t of tenants) {
      const planSlug = t.subscription?.plan.slug ?? null;
      const extra = extras.get(t.id) ?? 0;
      result.set(t.id, {
        limit: effectiveAiMonthlyLimit({
          tenantLimit: t.whatsappAiMonthlyLimit,
          planLimits: platform.planLimits,
          planSlug,
          general: platform.general,
          extra,
        }),
        extra,
        source:
          t.whatsappAiMonthlyLimit !== null
            ? 'tenant'
            : planSlug !== null && typeof platform.planLimits[planSlug] === 'number'
              ? 'plan'
              : 'general',
        mode: t.whatsappAiMode === 'own' ? 'own' : 'platform',
        planSlug,
      });
    }
    return result;
  }

  /** null si el tenant no existe. */
  async forTenant(tenantId: string): Promise<WhatsappReplyLimit | null> {
    return (await this.forTenants([tenantId])).get(tenantId) ?? null;
  }

  /**
   * Paquete con el que el negocio puede ampliar sus respuestas, o null si no
   * se le ofrece: sin la función, con su propia clave siempre (no le aportaría
   * nada), sin tope, o si el catálogo no tiene ninguno.
   */
  async packFor(
    tenantId: string,
    known?: WhatsappReplyLimit | null,
  ): Promise<AiReplyPackDto | null> {
    const limit = known ?? (await this.forTenant(tenantId));
    if (!limit || limit.mode === 'own' || limit.limit === null) return null;
    if (!(await tenantHasFeature(this.admin, tenantId, 'whatsapp_business'))) return null;
    return findPack(this.admin, tenantId, 'whatsapp', limit.planSlug);
  }
}
