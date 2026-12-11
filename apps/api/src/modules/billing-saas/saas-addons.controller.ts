import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AssignAddonSchema,
  RemoveTenantAddonQuerySchema,
  SetAddonBillingModeSchema,
  StartAddonTrialSchema,
  UpsertSaasAddonSchema,
  type AdminAddonAnalyticsDto,
  type SaasAddonDto,
  type TenantBillingSummaryDto,
  type TenantLimitsDto,
  type SepaContractPreviewDto,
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

import { SaasAddonsService } from './saas-addons.service';

import type { Request } from 'express';

class UpsertSaasAddonDto extends createZodDto(UpsertSaasAddonSchema) {}
class AssignAddonDto extends createZodDto(AssignAddonSchema) {}
class RemoveTenantAddonQueryDto extends createZodDto(RemoveTenantAddonQuerySchema) {}
class SetAddonBillingModeDto extends createZodDto(SetAddonBillingModeSchema) {}
class StartAddonTrialDto extends createZodDto(StartAddonTrialSchema) {}

const AUDITED_FIELDS = [
  'slug',
  'name',
  'description',
  'priceMonthly',
  'feature',
  'grantsUnits',
  'grantsFacilities',
  'grantsUsers',
  'grantsAiQueries',
  'grantsWhatsappReplies',
  'grantsWebChatReplies',
  'priceTiers',
  'planSlugs',
  'maxQuantity',
  'isActive',
] as const;

/** Campos del extra que han cambiado: `{campo: {from, to}}`. */
function catalogDiff(
  before: SaasAddonDto | null,
  after: SaasAddonDto,
): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of AUDITED_FIELDS) {
    const from = before ? before[k] : null;
    const to = after[k];
    if (JSON.stringify(from ?? null) !== JSON.stringify(to ?? null)) out[k] = { from, to };
  }
  return out;
}

/** Extrae IP + user-agent del request para dejar rastro en la auditoría. */
function extractMeta(req: Request): { ipAddress: string | null; userAgent: string | null } {
  return {
    ipAddress: req.ip ?? null,
    userAgent: req.header('user-agent') ?? null,
  };
}

/**
 * Gestión del catálogo de add-ons facturables del SaaS y su asignación por
 * tenant. Solo super admin (`AdminGuard`). `@Public()` salta el JwtAuthGuard de
 * tenant (el caller es un super admin con su propio token).
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class SaasAddonsController {
  constructor(
    private readonly service: SaasAddonsService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  @Get('addons/analytics')
  analytics(): Promise<AdminAddonAnalyticsDto[]> {
    return this.service.catalogAnalytics();
  }

  @Get('addons')
  listCatalog(): Promise<SaasAddonDto[]> {
    return this.service.listCatalog();
  }

  @RequireSuperadmin()
  @Post('addons')
  async createAddon(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpsertSaasAddonDto,
    @Req() req: Request,
  ): Promise<SaasAddonDto> {
    const created = await this.service.createAddon(body, admin.sub);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.created',
      targetType: 'saas_addon',
      targetId: created.id,
      changes: { slug: created.slug, name: created.name, priceMonthly: created.priceMonthly },
      ...extractMeta(req),
    });
    return created;
  }

  @RequireSuperadmin()
  @Patch('addons/:id')
  async updateAddon(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpsertSaasAddonDto,
    @Req() req: Request,
  ): Promise<SaasAddonDto> {
    const before = (await this.service.listCatalog()).find((a) => a.id === id) ?? null;
    const updated = await this.service.updateAddon(id, body, admin.sub);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.updated',
      targetType: 'saas_addon',
      targetId: id,
      // Lo que cambió, con su valor anterior (activo, capacidad, planes, tramos…).
      changes: { slug: updated.slug, name: updated.name, changed: catalogDiff(before, updated) },
      ...extractMeta(req),
    });
    return updated;
  }

  @Get('tenants/:id/limits')
  tenantLimits(@Param('id', new ParseUUIDPipe()) id: string): Promise<TenantLimitsDto> {
    return this.service.tenantLimits(id);
  }

  @Get('tenants/:id/billing-summary')
  billingSummary(@Param('id', new ParseUUIDPipe()) id: string): Promise<TenantBillingSummaryDto> {
    return this.service.billingSummary(id);
  }

  /**
   * Antes de asignarle la domiciliación SEPA (o de proponérsela o darle la
   * prueba): cuántos clientes domiciliados tiene y en qué tramo caería.
   */
  @Get('tenants/:id/sepa-contract-preview')
  sepaContractPreview(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<SepaContractPreviewDto> {
    return this.service.sepaContractPreview(id);
  }

  @RequireSuperadmin()
  @Post('tenants/:id/addons')
  async assign(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AssignAddonDto,
    @Req() req: Request,
  ): Promise<TenantBillingSummaryDto> {
    const summary = await this.service.assign(id, body);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.assigned',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { addonId: body.addonId, quantity: body.quantity ?? null },
      ...extractMeta(req),
    });
    return summary;
  }

  @RequireSuperadmin()
  @Delete('tenants/:id/addons/:assignmentId')
  async remove(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Query() query: RemoveTenantAddonQueryDto,
    @Req() req: Request,
  ): Promise<TenantBillingSummaryDto> {
    const addonName = await this.service.assignmentName(id, assignmentId);
    const forgiveDebt = query.forgiveDebt === true;
    const atPeriodEnd = query.atPeriodEnd === true;
    const summary = await this.service.remove(id, assignmentId, { forgiveDebt, atPeriodEnd });
    // Con meses sin pagar no se borra: queda cancelado con su deuda. Con la baja
    // al final del mes pagado, sigue hasta esa fecha.
    const kept = summary.addons.find((a) => a.id === assignmentId);
    const scheduled = !!kept?.cancelAt && !kept.cancelled;
    await this.audit.record({
      superAdminId: admin.sub,
      action: scheduled
        ? 'admin.saas_addon.cancel_scheduled'
        : kept
          ? 'admin.saas_addon.cancelled_with_debt'
          : 'admin.saas_addon.removed',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: {
        assignmentId,
        addonName,
        ...(forgiveDebt ? { forgiveDebt: true } : {}),
        ...(scheduled ? { cancelAt: kept!.cancelAt } : {}),
        ...(kept && !scheduled ? { pendingAmount: kept.pendingAmount ?? 0 } : {}),
      },
      ...extractMeta(req),
    });
    return summary;
  }

  /** Prueba gratis de un extra durante unos días (activa su función con fecha de fin). */
  @RequireSuperadmin()
  @Post('tenants/:id/addon-trials/:addonId')
  async startTrial(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('addonId', new ParseUUIDPipe()) addonId: string,
    @Body() body: StartAddonTrialDto,
    @Req() req: Request,
  ): Promise<{ feature: string; expiresAt: string }> {
    const result = await this.service.startTrial(id, addonId, body.days);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.trial_started',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { addonId, days: body.days, expiresAt: result.expiresAt },
      ...extractMeta(req),
    });
    return result;
  }

  @RequireSuperadmin()
  @Post('tenants/:id/addons/:assignmentId/suspend')
  async suspend(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Req() req: Request,
  ): Promise<TenantBillingSummaryDto> {
    const summary = await this.service.suspend(id, assignmentId);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.suspended',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { assignmentId },
      ...extractMeta(req),
    });
    return summary;
  }

  @RequireSuperadmin()
  @Post('tenants/:id/addons/:assignmentId/billing-mode')
  async setBillingMode(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Body() body: SetAddonBillingModeDto,
    @Req() req: Request,
  ): Promise<TenantBillingSummaryDto> {
    const summary = await this.service.setBillingMode(id, assignmentId, body.mode);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.billing_mode_changed',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { assignmentId, mode: body.mode },
      ...extractMeta(req),
    });
    return summary;
  }

  /** Deja sin efecto la baja programada de un extra. */
  @RequireSuperadmin()
  @Post('tenants/:id/addons/:assignmentId/keep')
  async keep(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Req() req: Request,
  ): Promise<TenantBillingSummaryDto> {
    const summary = await this.service.keep(id, assignmentId);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.cancel_undone',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { assignmentId },
      ...extractMeta(req),
    });
    return summary;
  }

  @RequireSuperadmin()
  @Post('tenants/:id/addons/:assignmentId/reactivate')
  async reactivate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Req() req: Request,
  ): Promise<TenantBillingSummaryDto> {
    const summary = await this.service.reactivate(id, assignmentId);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.saas_addon.reactivated',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { assignmentId },
      ...extractMeta(req),
    });
    return summary;
  }
}
