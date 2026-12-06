import { Injectable } from '@nestjs/common';
import {
  DEMO_TENANT_TAG,
  effectiveFeaturesFromList,
  resolvePlanFeatures,
  type TenantFeature,
} from '@storageos/shared';

import { platformNewsOptOutsFor } from '../../common/marketing/platform-news-opt-out';
import { lastTeamActivityByTenant } from '../../common/team-activity';
import { liveOverrideWhere } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminTenantsService } from './admin-tenants.service';

import type { Prisma } from '@storageos/database';
import type { AnnouncementSegment } from '@storageos/shared';

export interface SegmentTenant {
  id: string;
  name: string;
  billingEmail: string | null;
}

export interface SegmentRecipient {
  tenantId: string;
  tenantName: string;
  email: string;
  /** Usuario propietario (null si es el email de facturación). */
  userId: string | null;
  fullName: string | null;
  optedOut: boolean;
  /** Dirección bloqueada (rebote permanente, queja…): no sale. */
  blocked?: string | null;
}

export interface SegmentOptions {
  /**
   * Comunicación comercial: las cuentas exentas quedan fuera salvo que el
   * segmento las incluya a propósito (`includeExempt`) o se elijan a mano.
   */
  commercial?: boolean;
}

/**
 * Resuelve un segmento de tenants (anuncios y encuestas). Nunca incluye a los
 * dados de baja, a los borrados ni a la cuenta de demostración (su propietario
 * es el correo del super admin que la creó y la enseña a los prospectos).
 */
@Injectable()
export class AdminSegmentService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly tenants: AdminTenantsService,
  ) {}

  async tenantsFor(
    segment: AnnouncementSegment,
    opts: SegmentOptions = {},
  ): Promise<SegmentTenant[]> {
    const where: Prisma.TenantWhereInput = {
      deletedAt: null,
      NOT: { tags: { has: DEMO_TENANT_TAG } },
    };
    if (segment.tenantIds?.length) {
      where.id = { in: segment.tenantIds };
      where.status = { not: 'cancelled' };
    } else {
      // Las exentas reciben avisos de servicio; lo comercial, solo si se piden.
      if (opts.commercial && !segment.includeExempt) where.billingExempt = false;
      if (segment.audience === 'active') where.status = 'active';
      else if (segment.audience === 'trial') where.status = 'trial';
      else where.status = { in: ['active', 'trial'] };
      if (segment.tag) where.tags = { has: segment.tag };
      if (segment.plans?.length) {
        where.subscription = { plan: { slug: { in: segment.plans } } };
      }
      const and: Prisma.TenantWhereInput[] = [];
      if (segment.addons?.length) {
        and.push({
          subscriptionAddons: {
            some: { suspendedAt: null, addon: { slug: { in: segment.addons } } },
          },
        });
      }
      if (segment.missingAddons?.length) {
        and.push({
          subscriptionAddons: {
            none: { suspendedAt: null, addon: { slug: { in: segment.missingAddons } } },
          },
        });
      }
      if (and.length) where.AND = and;
    }

    let rows = await this.admin.tenant.findMany({
      where,
      select: { id: true, name: true, billingEmail: true },
      orderBy: { name: 'asc' },
    });
    if (segment.tenantIds?.length) return rows;

    if (segment.minFacilities != null || segment.maxFacilities != null) {
      const counts = await this.admin.facility.groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: rows.map((r) => r.id) }, deletedAt: null },
        _count: { _all: true },
      });
      const byTenant = new Map(counts.map((c) => [c.tenantId, c._count._all]));
      rows = rows.filter((r) => {
        const n = byTenant.get(r.id) ?? 0;
        if (segment.minFacilities != null && n < segment.minFacilities) return false;
        if (segment.maxFacilities != null && n > segment.maxFacilities) return false;
        return true;
      });
    }
    if (segment.inactiveDays != null) {
      const since = new Date(Date.now() - segment.inactiveDays * 86_400_000);
      const last = await lastTeamActivityByTenant(
        this.admin,
        rows.map((r) => r.id),
      );
      rows = rows.filter((r) => {
        const at = last.get(r.id);
        return !at || at < since;
      });
    }
    if (segment.missingAddons?.length) {
      rows = await this.withoutAddonFeatures(rows, segment.missingAddons);
    }
    if (segment.health?.length) {
      const wanted = new Set<string>(segment.health);
      const health = await this.tenants.getTenantsHealth();
      const ok = new Set(health.filter((h) => wanted.has(h.level)).map((h) => h.tenantId));
      rows = rows.filter((r) => ok.has(r.id));
    }
    return rows;
  }

  /**
   * «Sin el extra» deja fuera también a quien ya tiene su función por el plan,
   * un override o una prueba (p. ej. Pro trae SEPA): no se le ofrece lo que tiene.
   */
  private async withoutAddonFeatures(
    rows: SegmentTenant[],
    slugs: string[],
  ): Promise<SegmentTenant[]> {
    if (rows.length === 0) return rows;
    const addons = await this.admin.subscriptionAddon.findMany({
      where: { slug: { in: slugs }, feature: { not: null } },
      select: { feature: true },
    });
    const features = new Set(addons.map((a) => a.feature as TenantFeature));
    if (features.size === 0) return rows;
    const ids = rows.map((r) => r.id);
    const [subs, overrides] = await Promise.all([
      this.admin.tenantSubscription.findMany({
        where: { tenantId: { in: ids } },
        select: { tenantId: true, plan: { select: { slug: true, tenantFeatures: true } } },
      }),
      this.admin.tenantFeatureOverride.findMany({
        where: { tenantId: { in: ids }, ...liveOverrideWhere() },
        select: { tenantId: true, feature: true, enabled: true },
      }),
    ]);
    const planOf = new Map(subs.map((s) => [s.tenantId, s.plan]));
    const overridesOf = new Map<string, { feature: TenantFeature; enabled: boolean }[]>();
    for (const o of overrides) {
      const list = overridesOf.get(o.tenantId) ?? [];
      list.push({ feature: o.feature as TenantFeature, enabled: o.enabled });
      overridesOf.set(o.tenantId, list);
    }
    return rows.filter((r) => {
      const plan = planOf.get(r.id);
      const has = effectiveFeaturesFromList(
        plan ? resolvePlanFeatures(plan) : [],
        overridesOf.get(r.id) ?? [],
      );
      return !has.some((f) => features.has(f));
    });
  }

  /**
   * Destinatarios: los propietarios activos con el email verificado; sin
   * ninguno, el email de facturación (salvo en los comerciales, que van solo
   * a usuarios para poder darse de baja). Una cuenta sin activar (propietario
   * con el email sin verificar) no recibe nada: su email de facturación es el
   * mismo del alta, que nadie ha confirmado.
   */
  async recipientsFor(tenants: SegmentTenant[], commercial: boolean): Promise<SegmentRecipient[]> {
    if (tenants.length === 0) return [];
    const allOwners = await this.admin.user.findMany({
      where: {
        tenantId: { in: tenants.map((t) => t.id) },
        role: 'owner',
        isActive: true,
      },
      select: {
        id: true,
        tenantId: true,
        email: true,
        fullName: true,
        emailVerifiedAt: true,
      },
    });
    const owners = allOwners.filter((o) => o.emailVerifiedAt);
    const notActivated = new Set(
      allOwners.filter((o) => !o.emailVerifiedAt).map((o) => o.tenantId),
    );
    // Baja de las novedades y ofertas: va por dirección (vale para todas las
    // cuentas con ese email, y la activa también una queja de spam).
    const optOuts = commercial
      ? await platformNewsOptOutsFor(
          this.admin,
          owners.map((o) => o.email),
        )
      : new Map<string, unknown>();
    const byTenant = new Map<string, typeof owners>();
    for (const o of owners) {
      const list = byTenant.get(o.tenantId) ?? [];
      list.push(o);
      byTenant.set(o.tenantId, list);
    }
    const out: SegmentRecipient[] = [];
    for (const t of tenants) {
      const seen = new Set<string>();
      for (const o of byTenant.get(t.id) ?? []) {
        const email = o.email.toLowerCase();
        if (seen.has(email)) continue;
        seen.add(email);
        out.push({
          tenantId: t.id,
          tenantName: t.name,
          email,
          userId: o.id,
          fullName: o.fullName,
          optedOut: commercial && optOuts.has(email),
        });
      }
      if (seen.size === 0 && !commercial && t.billingEmail && !notActivated.has(t.id)) {
        out.push({
          tenantId: t.id,
          tenantName: t.name,
          email: t.billingEmail.toLowerCase(),
          userId: null,
          fullName: null,
          optedOut: false,
        });
      }
    }
    return out;
  }

  /** Marca las direcciones bloqueadas para todo (rebote permanente, queja grave…). */
  async markBlocked(recipients: SegmentRecipient[]): Promise<SegmentRecipient[]> {
    if (recipients.length === 0) return recipients;
    const rows = await this.admin.emailSuppression.findMany({
      where: {
        email: { in: [...new Set(recipients.map((r) => r.email))] },
        tenantId: null,
        scope: 'all',
      },
      select: { email: true, reason: true },
    });
    const byEmail = new Map(rows.map((r) => [r.email, r.reason]));
    return recipients.map((r) => ({ ...r, blocked: byEmail.get(r.email) ?? null }));
  }
}
