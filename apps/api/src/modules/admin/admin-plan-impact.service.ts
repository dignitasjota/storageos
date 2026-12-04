import {
  Body,
  Controller,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  FEATURE_LABELS,
  PlanImpactRequestSchema,
  expandIncludedFeatures,
  planFeatureDiff,
  resolvePlanFeatures,
  type PlanImpactDto,
  type PlanImpactRequestInput,
  type TenantFeature,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { billableUnits } from '../billing-saas/billable-units';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminTenantsService } from './admin-tenants.service';
import { AdminGuard } from './admin.guard';

/** Cuentas vivas en un plan: ni borradas ni dadas de baja. */
const LIVE = { deletedAt: null, status: { not: 'cancelled' as const } };

const RESOURCE_LABEL = { units: 'trasteros', facilities: 'locales', users: 'usuarios' } as const;

/**
 * Impacto de editar un plan ANTES de guardarlo (mejora 5 de «Catálogo y
 * precios», 2026-12-04): qué funciones se quitan y quién las usa (las señales
 * de Adopción), qué extras pasan a ir incluidos y a quién se le darán de baja,
 * y qué cuentas quedarían por encima de un límite que baja (contando sus
 * extras de capacidad). Solo lectura.
 */
@Injectable()
export class AdminPlanImpactService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly tenants: AdminTenantsService,
  ) {}

  async impact(planId: string, input: PlanImpactRequestInput): Promise<PlanImpactDto> {
    const plan = await this.admin.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!plan)
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    const subs = await this.admin.tenantSubscription.findMany({
      where: { planId, tenant: LIVE },
      select: { tenantId: true, tenant: { select: { name: true } } },
    });
    const ids = subs.map((s) => s.tenantId);
    const nameOf = new Map(subs.map((s) => [s.tenantId, s.tenant.name]));
    const before = resolvePlanFeatures(plan);
    const after = input.tenantFeatures ?? before;
    // Con lo que cada función trae consigo (SEO Avanzado incluye SEO local).
    const { removed, added } = planFeatureDiff(
      expandIncludedFeatures(before),
      expandIncludedFeatures(after),
    );

    // ---- funciones que se quitan: quién las usa (Adopción) y no las tiene aparte
    const removedFeatures: PlanImpactDto['removedFeatures'] = [];
    const removedUnused: PlanImpactDto['removedUnused'] = [];
    if (removed.length > 0 && ids.length > 0) {
      const [adoption, overrides, paid] = await Promise.all([
        this.tenants.getAdoption(),
        this.admin.tenantFeatureOverride.findMany({
          where: {
            tenantId: { in: ids },
            feature: { in: removed },
            enabled: true,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { tenantId: true, feature: true },
        }),
        this.admin.tenantSubscriptionAddon.findMany({
          where: {
            tenantId: { in: ids },
            suspendedAt: null,
            cancelledAt: null,
            addon: { feature: { in: removed } },
          },
          select: { tenantId: true, addon: { select: { feature: true } } },
        }),
      ]);
      const keeps = new Set([
        ...overrides.map((o) => `${o.tenantId}:${o.feature}`),
        ...paid.map((p) => `${p.tenantId}:${p.addon.feature}`),
      ]);
      const inPlan = new Set(ids);
      for (const f of removed) {
        const users = adoption.tenants
          .filter(
            (t) =>
              inPlan.has(t.tenantId) &&
              !keeps.has(`${t.tenantId}:${f}`) &&
              t.features.some((x) => x.feature === f && x.used),
          )
          .map((t) => ({ id: t.tenantId, name: t.name }));
        if (users.length > 0)
          removedFeatures.push({ feature: f, label: FEATURE_LABELS[f], tenants: users });
        else removedUnused.push({ feature: f, label: FEATURE_LABELS[f] });
      }
    } else {
      for (const f of removed) removedUnused.push({ feature: f, label: FEATURE_LABELS[f] });
    }

    // ---- extras que pasan a ir incluidos (se dan de baja a quien los paga)
    const addonsIncluded: PlanImpactDto['addonsIncluded'] = [];
    if (added.length > 0 && ids.length > 0) {
      const rows = await this.admin.tenantSubscriptionAddon.findMany({
        where: {
          tenantId: { in: ids },
          suspendedAt: null,
          cancelledAt: null,
          addon: { isSystem: false, feature: { in: added } },
        },
        select: { tenantId: true, addon: { select: { id: true, name: true, feature: true } } },
      });
      const byAddon = new Map<string, PlanImpactDto['addonsIncluded'][number]>();
      for (const r of rows) {
        const entry = byAddon.get(r.addon.id) ?? {
          addonId: r.addon.id,
          name: r.addon.name,
          feature: (r.addon.feature as TenantFeature | null) ?? null,
          tenants: [],
        };
        entry.tenants.push({ id: r.tenantId, name: nameOf.get(r.tenantId) ?? '—' });
        byAddon.set(r.addon.id, entry);
      }
      addonsIncluded.push(...byAddon.values());
    }

    // ---- límites que bajan
    const overLimits: PlanImpactDto['overLimits'] = [];
    const lowered = (['units', 'facilities', 'users'] as const).filter((r) => {
      const key = r === 'units' ? 'maxUnits' : r === 'facilities' ? 'maxFacilities' : 'maxUsers';
      const next = input[key];
      if (next === undefined || next === null) return false;
      const current = plan[key];
      return current == null || next < current;
    });
    if (lowered.length > 0 && ids.length > 0) {
      const now = new Date();
      const [facilities, users, invites, capacity] = await Promise.all([
        this.admin.facility.groupBy({
          by: ['tenantId'],
          where: { tenantId: { in: ids }, deletedAt: null },
          _count: { _all: true },
        }),
        this.admin.user.groupBy({
          by: ['tenantId'],
          where: { tenantId: { in: ids }, isActive: true },
          _count: { _all: true },
        }),
        this.admin.invitation.groupBy({
          by: ['tenantId'],
          where: {
            tenantId: { in: ids },
            acceptedAt: null,
            revokedAt: null,
            expiresAt: { gt: now },
          },
          _count: { _all: true },
        }),
        this.admin.tenantSubscriptionAddon.findMany({
          where: { tenantId: { in: ids }, suspendedAt: null },
          select: {
            tenantId: true,
            quantity: true,
            addon: { select: { grantsUnits: true, grantsFacilities: true, grantsUsers: true } },
          },
        }),
      ]);
      const count = (rows: { tenantId: string; _count: { _all: number } }[], id: string) =>
        rows.find((r) => r.tenantId === id)?._count._all ?? 0;
      const grant = (id: string, k: 'grantsUnits' | 'grantsFacilities' | 'grantsUsers') =>
        capacity
          .filter((c) => c.tenantId === id)
          .reduce((s, c) => s + (c.addon[k] ?? 0) * c.quantity, 0);
      for (const r of lowered) {
        const key = r === 'units' ? 'maxUnits' : r === 'facilities' ? 'maxFacilities' : 'maxUsers';
        const limit = input[key] as number;
        const g =
          r === 'units' ? 'grantsUnits' : r === 'facilities' ? 'grantsFacilities' : 'grantsUsers';
        const over: PlanImpactDto['overLimits'][number]['tenants'] = [];
        for (const id of ids) {
          const used =
            r === 'units'
              ? await billableUnits(this.admin, id)
              : r === 'facilities'
                ? count(facilities, id)
                : count(users, id) + count(invites, id);
          const own = limit + grant(id, g);
          if (used > own) over.push({ id, name: nameOf.get(id) ?? '—', used, limit: own });
        }
        if (over.length > 0)
          overLimits.push({ resource: r, label: RESOURCE_LABEL[r], limit, tenants: over });
      }
    }

    return { tenants: ids.length, removedFeatures, removedUnused, addonsIncluded, overLimits };
  }
}

class PlanImpactRequestDto extends createZodDto(PlanImpactRequestSchema) {}

/** Impacto de editar un plan, antes de guardarlo. */
@Public()
@Controller('admin/plans')
@UseGuards(AdminGuard)
export class AdminPlanImpactController {
  constructor(private readonly service: AdminPlanImpactService) {}

  @Post(':id/impact')
  @HttpCode(HttpStatus.OK)
  impact(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: PlanImpactRequestDto,
  ): Promise<PlanImpactDto> {
    return this.service.impact(id, input);
  }
}
