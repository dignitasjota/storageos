import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  UpsertSubscriptionPlanSchema,
  type PlanPricePreviewDto,
  type PublicAddonCatalogDto,
  type SubscriptionPlanDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminGuard } from '../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';

import { SubscriptionPlansService } from './subscription-plans.service';

import type { Request } from 'express';

class UpsertSubscriptionPlanDto extends createZodDto(UpsertSubscriptionPlanSchema) {}
class UpdateSubscriptionPlanDto extends createZodDto(UpsertSubscriptionPlanSchema.partial()) {}

/** Extrae IP + user-agent del request para dejar rastro en la auditoría. */
function extractMeta(req: Request): { ipAddress: string | null; userAgent: string | null } {
  return {
    ipAddress: req.ip ?? null,
    userAgent: req.header('user-agent') ?? null,
  };
}

/** Precio de la vista previa: un número ≥ 0, o null si no se manda. */
function parsePrice(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Lo que se guarda de un plan en el registro de acciones. */
const AUDITED_FIELDS = [
  'name',
  'description',
  'priceMonthly',
  'priceYearly',
  'stripePriceId',
  'stripePriceIdYearly',
  'maxUnits',
  'maxFacilities',
  'maxUsers',
  'includedUnits',
  'tenantFeatures',
  'isActive',
  'isPublic',
] as const satisfies readonly (keyof SubscriptionPlanDto)[];

function auditedFields(p: SubscriptionPlanDto): Record<string, unknown> {
  return Object.fromEntries(AUDITED_FIELDS.map((k) => [k, p[k]]));
}

/** Solo lo que cambió, con el valor de antes y el de después. */
function auditDiff(
  before: SubscriptionPlanDto,
  after: SubscriptionPlanDto,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of AUDITED_FIELDS) {
    const same =
      k === 'tenantFeatures'
        ? [...before[k]].sort().join(',') === [...after[k]].sort().join(',')
        : before[k] === after[k];
    if (!same) {
      b[k] = before[k];
      a[k] = after[k];
    }
  }
  return { before: b, after: a };
}

/**
 * CRUD de planes de suscripcion SaaS.
 *
 * - `GET /subscription-plans` es PUBLICO porque la landing / pricing publica
 *   lo necesita para listar tarifas sin sesion.
 * - `GET /subscription-plans/admin` y las mutaciones gestionan el catalogo de
 *   planes de la PLATAFORMA, por lo que solo un super admin debe tocarlos. Se
 *   protegen con `@UseGuards(AdminGuard)` (JWT `purpose='superadmin'`). El
 *   `@Public()` por endpoint salta el `JwtAuthGuard` global de tenant; el
 *   caller no es un user de tenant sino un super admin con su propio token.
 */
@Controller('subscription-plans')
export class SubscriptionPlansController {
  constructor(
    private readonly service: SubscriptionPlansService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  @Public()
  @Get()
  async list(): Promise<SubscriptionPlanDto[]> {
    return this.service.list();
  }

  /** Complementos que anuncia la web (precio de hoy, sin los internos). */
  @Public()
  @Get('addons')
  async listAddons(): Promise<PublicAddonCatalogDto> {
    return this.service.listPublicAddons();
  }

  @Public()
  @UseGuards(AdminGuard)
  @Get('admin')
  async listAll(): Promise<SubscriptionPlanDto[]> {
    return this.service.listAll();
  }

  /** A quién afecta un precio nuevo (mensual, anual o los dos). */
  @Public()
  @UseGuards(AdminGuard)
  @Get('admin/:id/price-preview')
  pricePreview(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('priceMonthly') priceMonthly?: string,
    @Query('priceYearly') priceYearly?: string,
  ): Promise<PlanPricePreviewDto> {
    return this.service.pricePreview(id, {
      monthly: parsePrice(priceMonthly),
      yearly: parsePrice(priceYearly),
    });
  }

  @Public()
  @UseGuards(AdminGuard)
  @RequireSuperadmin()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: UpsertSubscriptionPlanDto,
    @Req() req: Request,
  ): Promise<SubscriptionPlanDto> {
    const created = await this.service.create(input, admin.sub);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.plan.created',
      targetType: 'subscription_plan',
      targetId: created.id,
      changes: { after: auditedFields(created) },
      ...extractMeta(req),
    });
    return created;
  }

  @Public()
  @UseGuards(AdminGuard)
  @RequireSuperadmin()
  @Patch(':id')
  async update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateSubscriptionPlanDto,
    @Req() req: Request,
  ): Promise<SubscriptionPlanDto> {
    // El DTO partial declara las props como `slug?: string` (sin `| undefined`
    // por exactOptionalPropertyTypes); el service las acepta porque hace
    // spread condicional. Casteamos explicitamente para evitar warning.
    const before = await this.service.getById(id);
    const updated = await this.service.update(
      id,
      input as Parameters<typeof this.service.update>[1],
      admin.sub,
    );
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.plan.updated',
      targetType: 'subscription_plan',
      targetId: id,
      changes: { slug: updated.slug, ...auditDiff(before, updated) },
      ...extractMeta(req),
    });
    return updated;
  }

  /**
   * «Restaurar valores de serie»: vuelve a poner en un plan de serie las
   * funciones del código (lo editado en el panel manda hasta que se pulse).
   */
  @Public()
  @UseGuards(AdminGuard)
  @RequireSuperadmin()
  @Post(':id/restore-defaults')
  @HttpCode(HttpStatus.OK)
  async restoreDefaults(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<SubscriptionPlanDto> {
    const before = await this.service.getById(id);
    const updated = await this.service.restoreDefaults(id, admin.sub);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.plan.defaults_restored',
      targetType: 'subscription_plan',
      targetId: id,
      changes: { slug: updated.slug, ...auditDiff(before, updated) },
      ...extractMeta(req),
    });
    return updated;
  }

  @Public()
  @UseGuards(AdminGuard)
  @RequireSuperadmin()
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deactivate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.service.deactivate(id);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.plan.deactivated',
      targetType: 'subscription_plan',
      targetId: id,
      ...extractMeta(req),
    });
  }
}
