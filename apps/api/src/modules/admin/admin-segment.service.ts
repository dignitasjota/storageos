import { Injectable } from '@nestjs/common';
import {
  DEMO_TENANT_TAG,
  effectiveFeaturesFromList,
  resolvePlanFeatures,
  type TenantFeature,
} from '@storageos/shared';

import { platformNewsOptOutsFor } from '../../common/marketing/platform-news-opt-out';
import { tenantMetricsState } from '../../common/saas-metrics';
import { lastTeamActivityByTenant } from '../../common/team-activity';
import { liveOverrideWhere } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { SUPPRESSION_REASON_LABELS } from '../email/email-suppressions.service';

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

/** Un tenant que cumple los filtros pero se queda fuera, y por qué. */
export interface ExcludedSegmentTenant {
  id: string;
  name: string;
  reason: 'demo' | 'exempt';
}

/** Un tenant al que no se puede escribir (sin activar o sin nadie a quien enviarlo). */
export interface UnreachableTenant {
  tenantId: string;
  tenantName: string;
  reason: 'not_activated' | 'no_recipient';
}

export interface SegmentOptions {
  /**
   * Comunicación comercial: las cuentas exentas quedan fuera salvo que el
   * segmento las incluya a propósito (`includeExempt`) o se elijan a mano.
   */
  commercial?: boolean;
  /**
   * Solo cuentas que pagan: quedan fuera las pruebas terminadas sin pagar
   * (solo lectura), salvo que se elijan a mano o se pida esa situación de cobro.
   */
  payingOnly?: boolean;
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
    return (await this.resolveTenants(segment, opts)).tenants;
  }

  /**
   * Los tenants del segmento y, aparte, los que cumplen los filtros pero se
   * quedan fuera: la cuenta de demostración (siempre) y las exentas en lo
   * comercial (salvo `includeExempt` o elegidas a mano).
   */
  async resolveTenants(
    segment: AnnouncementSegment,
    opts: SegmentOptions = {},
  ): Promise<{ tenants: SegmentTenant[]; excluded: ExcludedSegmentTenant[] }> {
    const where: Prisma.TenantWhereInput = { deletedAt: null };
    const selection = !!segment.tenantIds?.length;
    if (segment.tenantIds?.length) {
      where.id = { in: segment.tenantIds };
      where.status = { not: 'cancelled' };
    } else {
      const statuses: ('active' | 'trial' | 'suspended')[] =
        segment.audience === 'active'
          ? ['active']
          : segment.audience === 'trial'
            ? ['trial']
            : ['active', 'trial'];
      // Los suspendidos solo entran si se pide esa situación de cobro; las
      // cuentas en prueba, también si se elige «En prueba» con «Activos».
      if (segment.billingStates?.includes('suspended')) statuses.push('suspended');
      if (segment.billingStates?.includes('trial') && !statuses.includes('trial')) {
        statuses.push('trial');
      }
      where.status = { in: statuses };
      if (segment.tag) where.tags = { has: segment.tag };
      const sub: Prisma.TenantSubscriptionWhereInput = {};
      if (segment.plans?.length) sub.plan = { slug: { in: segment.plans } };
      if (segment.billingModes?.length) sub.billingMode = { in: segment.billingModes };
      if (Object.keys(sub).length) where.subscription = sub;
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

    const found = await this.admin.tenant.findMany({
      where,
      select: {
        id: true,
        name: true,
        billingEmail: true,
        tags: true,
        billingExempt: true,
        status: true,
        subscription: { select: { status: true } },
      },
      orderBy: { name: 'asc' },
    });
    let rows = found;

    if (!selection) {
      if (opts.payingOnly && !segment.billingStates?.includes('read_only')) {
        rows = rows.filter(
          (r) => tenantMetricsState(r.status, r.subscription?.status) !== 'read_only',
        );
      }
      if (segment.billingStates?.length) {
        const wanted = new Set<string>(segment.billingStates);
        rows = rows.filter((r) => wanted.has(tenantMetricsState(r.status, r.subscription?.status)));
      }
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
      if (
        segment.missingAddons?.length ||
        segment.features?.length ||
        segment.missingFeatures?.length
      ) {
        const missingFromAddons = segment.missingAddons?.length
          ? await this.addonFeatures(segment.missingAddons)
          : new Set<TenantFeature>();
        const wanted = new Set<TenantFeature>(segment.features ?? []);
        const missing = new Set<TenantFeature>([
          ...(segment.missingFeatures ?? []),
          ...missingFromAddons,
        ]);
        const featuresOf = await this.featuresOf(rows.map((r) => r.id));
        rows = rows.filter((r) => {
          const has = featuresOf.get(r.id) ?? new Set<TenantFeature>();
          if (wanted.size > 0 && ![...wanted].some((f) => has.has(f))) return false;
          return ![...missing].some((f) => has.has(f));
        });
      }
      if (segment.health?.length) {
        const wanted = new Set<string>(segment.health);
        const health = await this.tenants.getTenantsHealth();
        const ok = new Set(health.filter((h) => wanted.has(h.level)).map((h) => h.tenantId));
        rows = rows.filter((r) => ok.has(r.id));
      }
    }

    const tenants: SegmentTenant[] = [];
    const excluded: ExcludedSegmentTenant[] = [];
    for (const r of rows) {
      if (r.tags.includes(DEMO_TENANT_TAG)) {
        excluded.push({ id: r.id, name: r.name, reason: 'demo' });
      } else if (r.billingExempt && opts.commercial && !selection && !segment.includeExempt) {
        // Las exentas reciben avisos de servicio; lo comercial, solo si se piden.
        excluded.push({ id: r.id, name: r.name, reason: 'exempt' });
      } else {
        tenants.push({ id: r.id, name: r.name, billingEmail: r.billingEmail });
      }
    }
    return { tenants, excluded };
  }

  /** Funciones que dan unos extras (por su slug). */
  private async addonFeatures(slugs: string[]): Promise<Set<TenantFeature>> {
    const addons = await this.admin.subscriptionAddon.findMany({
      where: { slug: { in: slugs }, feature: { not: null } },
      select: { feature: true },
    });
    return new Set(addons.map((a) => a.feature as TenantFeature));
  }

  /**
   * Funciones que tiene cada tenant de verdad: las de su plan más los
   * overrides vivos (cortesías, extras contratados, pruebas).
   */
  private async featuresOf(ids: string[]): Promise<Map<string, Set<TenantFeature>>> {
    const out = new Map<string, Set<TenantFeature>>();
    if (ids.length === 0) return out;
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
    for (const id of ids) {
      const plan = planOf.get(id);
      out.set(
        id,
        new Set(
          effectiveFeaturesFromList(
            plan ? resolvePlanFeatures(plan) : [],
            overridesOf.get(id) ?? [],
          ),
        ),
      );
    }
    return out;
  }

  /**
   * Destinatarios: los propietarios activos con el email verificado; sin
   * ninguno, el email de facturación (salvo en los comerciales, que van solo
   * a usuarios para poder darse de baja). Una cuenta sin activar (propietario
   * con el email sin verificar) no recibe nada: su email de facturación es el
   * mismo del alta, que nadie ha confirmado.
   */
  async recipientsFor(tenants: SegmentTenant[], commercial: boolean): Promise<SegmentRecipient[]> {
    return (await this.recipientsWithExclusions(tenants, commercial)).recipients;
  }

  /** Como `recipientsFor`, y además los tenants a los que no se puede escribir y por qué. */
  async recipientsWithExclusions(
    tenants: SegmentTenant[],
    commercial: boolean,
  ): Promise<{ recipients: SegmentRecipient[]; unreachable: UnreachableTenant[] }> {
    if (tenants.length === 0) return { recipients: [], unreachable: [] };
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
    const unreachable: UnreachableTenant[] = [];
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
      if (seen.size > 0) continue;
      if (!commercial && t.billingEmail && !notActivated.has(t.id)) {
        out.push({
          tenantId: t.id,
          tenantName: t.name,
          email: t.billingEmail.toLowerCase(),
          userId: null,
          fullName: null,
          optedOut: false,
        });
      } else {
        unreachable.push({
          tenantId: t.id,
          tenantName: t.name,
          reason: notActivated.has(t.id) ? 'not_activated' : 'no_recipient',
        });
      }
    }
    return { recipients: out, unreachable };
  }

  /**
   * Marca las direcciones bloqueadas para todo (rebote permanente, queja
   * grave…) con el motivo en palabras.
   */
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
    // El motivo legible («Rebote permanente»), no el código del proveedor.
    const byEmail = new Map(
      rows.map((r) => [r.email, SUPPRESSION_REASON_LABELS[r.reason] ?? r.reason]),
    );
    return recipients.map((r) => ({ ...r, blocked: byEmail.get(r.email) ?? null }));
  }
}
