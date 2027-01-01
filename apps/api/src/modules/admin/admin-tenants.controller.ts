import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ADMIN_HEALTH_SEGMENTS,
  VerifyCustomDomainSchema,
  type AdminAdoptionDto,
  type AdminHealthSegment,
  type AdminTenantsHealthDto,
  type AdminAtRiskOverviewDto,
  type AdminCustomDomainDto,
  type AdminOnboardingDto,
  type AdminTenantConfigDto,
  type AdminTenantCustomerDto,
  type AdminTenantDto,
  type AdminTenantsListResponseDto,
  type AdminTenantFacilityDto,
  type AdminTenantFeaturesDto,
  SetTenantFeaturesSchema,
  type AdminTenantHealthDto,
  type AdminTenantSummaryDto,
  type AdminTimelineKind,
  type AdminTimelinePageDto,
  type AdminTenantInvoicingDto,
  type AdminTenantUnitDto,
  type AdminChangePlanPreviewDto,
  type AdminTenantNotesDto,
  type AdminTrialDto,
  type AdminTenantUserDto,
  AdminTenantActionSchema,
  ReactivateTenantSchema,
  SetPlatformNewsSchema,
  TenantResetSchema,
  type TenantResetPreviewDto,
  type TenantResetResultDto,
  AdminUpdateTenantSchema,
  ChangePlanSchema,
  SuspendTenantSchema,
  UpdateTenantNotesSchema,
  CreateManualSaasPaymentSchema,
  CreateTenantFollowupSchema,
  CreateTenantInteractionSchema,
  type TenantFollowupDto,
  ExtendTrialSchema,
  ExtendTrialsBatchSchema,
  AdminBulkTagsSchema,
  SetBillingExemptSchema,
  type ExtendTrialsBatchResultDto,
  type ImpersonationTokenDto,
  ImpersonateSchema,
  SetSubscriptionBillingModeSchema,
  AdminCancelPlatformSepaMandateSchema,
  type PlatformSepaMandateDto,
  type TenantInteractionDto,
  type TenantSubscriptionPaymentDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { BillingSaasService } from '../billing-saas/billing-saas.service';
import { PlatformSepaMandateService } from '../billing-saas/platform-sepa/platform-sepa-mandate.service';

import { AdminAtRiskOpsService } from './admin-at-risk-ops.service';
import { AdminAudit, AdminAuditRead } from './admin-audit.decorator';
import { AdminCustomDomainsService } from './admin-custom-domains.service';
import { AdminSupportService } from './admin-support.service';
import { AdminTenantConfigService } from './admin-tenant-config.service';
import { AdminTenantFollowupsService } from './admin-tenant-followups.service';
import { AdminTenantInteractionsService } from './admin-tenant-interactions.service';
import { AdminTenantResetService } from './admin-tenant-reset.service';
import { AdminTenantSummaryService } from './admin-tenant-summary.service';
import { AdminTenantTimelineService } from './admin-tenant-timeline.service';
import { AdminTenantsService } from './admin-tenants.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { ImpersonationService } from './impersonation.service';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Request, Response } from 'express';

class AdminTenantActionDto extends createZodDto(AdminTenantActionSchema) {}
class ReactivateTenantDto extends createZodDto(ReactivateTenantSchema) {}
class SetPlatformNewsDto extends createZodDto(SetPlatformNewsSchema) {}
class TenantResetDto extends createZodDto(TenantResetSchema) {}
class SuspendTenantDto extends createZodDto(SuspendTenantSchema) {}
class ExtendTrialDto extends createZodDto(ExtendTrialSchema) {}
class ExtendTrialsBatchDto extends createZodDto(ExtendTrialsBatchSchema) {}
class AdminBulkTagsDto extends createZodDto(AdminBulkTagsSchema) {}
class SetBillingExemptDto extends createZodDto(SetBillingExemptSchema) {}
class ChangePlanDto extends createZodDto(ChangePlanSchema) {}
class UpdateTenantNotesDto extends createZodDto(UpdateTenantNotesSchema) {}
class ImpersonateDto extends createZodDto(ImpersonateSchema) {}
class CreateTenantInteractionDto extends createZodDto(CreateTenantInteractionSchema) {}
class CreateTenantFollowupDto extends createZodDto(CreateTenantFollowupSchema) {}
class CreateManualSaasPaymentDto extends createZodDto(CreateManualSaasPaymentSchema) {}
class AdminUpdateTenantDto extends createZodDto(AdminUpdateTenantSchema) {}
class SetTenantFeaturesDto extends createZodDto(SetTenantFeaturesSchema) {}
class SetBillingModeDto extends createZodDto(SetSubscriptionBillingModeSchema) {}
class AdminCancelPlatformSepaMandateDto extends createZodDto(
  AdminCancelPlatformSepaMandateSchema,
) {}

interface RequestMetaInfo {
  ipAddress: string | null;
  userAgent: string | null;
}

function extractMeta(req: Request): RequestMetaInfo {
  return {
    ipAddress: req.ip ?? null,
    userAgent: req.header('user-agent') ?? null,
  };
}

@Public()
@UseGuards(AdminGuard)
@Controller('admin/tenants')
export class AdminTenantsController {
  constructor(
    private readonly tenants: AdminTenantsService,
    private readonly impersonation: ImpersonationService,
    private readonly saasBilling: BillingSaasService,
    private readonly interactions: AdminTenantInteractionsService,
    private readonly followups: AdminTenantFollowupsService,
    private readonly audit: SuperAdminAuditService,
    private readonly support: AdminSupportService,
    private readonly sepaMandate: PlatformSepaMandateService,
    private readonly config: AdminTenantConfigService,
    private readonly summaryService: AdminTenantSummaryService,
    private readonly timelineService: AdminTenantTimelineService,
    private readonly resetService: AdminTenantResetService,
    private readonly atRiskOps: AdminAtRiskOpsService,
    private readonly domainsAdmin: AdminCustomDomainsService,
  ) {}

  /** Edita datos básicos y fiscales del tenant (salen en sus facturas de suscripción). */
  @RequireSuperadmin()
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AdminUpdateTenantDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    await this.support.updateTenant(id, input, { superAdminId: admin.sub, ...meta });
    return this.tenants.detail(id);
  }

  /**
   * Baja (o alta) de la dirección del usuario en las novedades y ofertas de
   * TrasterOS. Volver a dar de alta a quien se dio de baja (o marcó spam) es
   * delicado: solo superadmin, y queda en el registro.
   */
  @RequireSuperadmin()
  @Post(':id/users/:userId/platform-news')
  @HttpCode(HttpStatus.OK)
  async setPlatformNews(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Body() body: SetPlatformNewsDto,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.setPlatformNews(id, userId, body.subscribed, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /** Reenvía la verificación de email de un usuario del tenant. */
  @Post(':id/users/:userId/resend-verification')
  @HttpCode(HttpStatus.OK)
  async resendVerification(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.resendVerification(id, userId, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /**
   * Verifica manualmente el email de un usuario (activa la cuenta desde
   * soporte, saltándose la demostración de propiedad del correo).
   * Superadmin-only, como el resto de acciones de seguridad de esta sección
   * (revoke-sessions/disable-2fa/deactivate).
   */
  @RequireSuperadmin()
  @Post(':id/users/:userId/verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.verifyEmailManually(id, userId, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /** Envía un email de restablecimiento de contraseña a un usuario del tenant. */
  @Post(':id/users/:userId/password-reset')
  @HttpCode(HttpStatus.OK)
  async passwordReset(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.sendPasswordReset(id, userId, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /** Cierra todas las sesiones de un usuario del tenant. */
  @RequireSuperadmin()
  @Post(':id/users/:userId/revoke-sessions')
  @HttpCode(HttpStatus.OK)
  async revokeSessions(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ revoked: number }> {
    const revoked = await this.support.revokeSessions(id, userId, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { revoked };
  }

  /** Desactiva el 2FA de un usuario del tenant (recuperación de cuenta). */
  @RequireSuperadmin()
  @Post(':id/users/:userId/disable-2fa')
  @HttpCode(HttpStatus.OK)
  async disableTwoFactor(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.disableTwoFactor(id, userId, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /** Desactiva un usuario del tenant (cierra sus sesiones). */
  @RequireSuperadmin()
  @Post(':id/users/:userId/deactivate')
  @HttpCode(HttpStatus.OK)
  async deactivateUser(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.setUserActive(id, userId, false, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /**
   * Reactiva un usuario del tenant. Superadmin-only: es la acción simétrica
   * de `deactivate` (que sí lo exige) — deshacer una desactivación de
   * seguridad no debe quedar al alcance del rol `support`.
   */
  @RequireSuperadmin()
  @Post(':id/users/:userId/reactivate')
  @HttpCode(HttpStatus.OK)
  async reactivateUser(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.support.setUserActive(id, userId, true, {
      superAdminId: admin.sub,
      ...extractMeta(req),
    });
    return { ok: true };
  }

  /** Histórico de conversaciones del super admin con el tenant. */
  @Get(':id/interactions')
  async listInteractions(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<TenantInteractionDto[]> {
    return this.interactions.list(id);
  }

  /** Notas estratégicas + LTV + tags del tenant (customer success). */
  @Get(':id/notes')
  async getNotes(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantNotesDto> {
    return this.tenants.getNotes(id);
  }

  @Put(':id/notes')
  @HttpCode(HttpStatus.OK)
  async updateNotes(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdateTenantNotesDto,
    @Req() req: Request,
  ): Promise<AdminTenantNotesDto> {
    const meta = extractMeta(req);
    return this.tenants.updateNotes(id, input, {
      superAdminId: admin.sub,
      reason: 'notes_updated',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /** Seguimientos/recordatorios sobre el tenant. */
  @Get(':id/followups')
  async listFollowups(@Param('id', new ParseUUIDPipe()) id: string): Promise<TenantFollowupDto[]> {
    return this.followups.listForTenant(id);
  }

  /** Crea un seguimiento/recordatorio sobre el tenant. */
  @Post(':id/followups')
  async createFollowup(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: CreateTenantFollowupDto,
    @Req() req: Request,
  ): Promise<TenantFollowupDto> {
    const meta = extractMeta(req);
    const created = await this.followups.create({ tenantId: id, superAdminId: admin.sub, input });
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.followup_created',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { followupId: created.id, dueDate: created.dueDate },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return created;
  }

  /** Registra una conversación (llamada/email/reunión/nota) con el tenant. */
  @Post(':id/interactions')
  async createInteraction(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: CreateTenantInteractionDto,
    @Req() req: Request,
  ): Promise<TenantInteractionDto> {
    const meta = extractMeta(req);
    const created = await this.interactions.create({
      tenantId: id,
      superAdminId: admin.sub,
      input,
    });
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.interaction_created',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { interactionId: created.id, type: created.type },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return created;
  }

  /** Borra una conversación registrada. */
  @Delete(':id/interactions/:interactionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeInteraction(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('interactionId', new ParseUUIDPipe()) interactionId: string,
    @Req() req: Request,
  ): Promise<void> {
    const meta = extractMeta(req);
    await this.interactions.remove(id, interactionId);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.interaction_deleted',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { interactionId },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /** Historial de pagos de la suscripción SaaS del tenant (desde BD). */
  @Get(':id/saas-payments')
  async saasPayments(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<TenantSubscriptionPaymentDto[]> {
    return this.saasBilling.listSaasPayments(id);
  }

  /** Sincroniza los pagos de la suscripción desde Stripe (backfill idempotente). */
  @Post(':id/saas-payments/sync')
  @RequireSuperadmin()
  @AdminAudit('admin.tenant.saas_payments_synced', 'tenant')
  @HttpCode(HttpStatus.OK)
  async syncSaasPayments(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ synced: number }> {
    return this.saasBilling.syncSaasPaymentsFromStripe(id);
  }

  /** Registra un pago manual (efectivo/transferencia/…) y extiende el periodo. */
  @RequireSuperadmin()
  @Post(':id/saas-payments/manual')
  @HttpCode(HttpStatus.CREATED)
  async createManualSaasPayment(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: CreateManualSaasPaymentDto,
    @Req() req: Request,
  ): Promise<TenantSubscriptionPaymentDto> {
    const meta = extractMeta(req);
    const payment = await this.saasBilling.recordManualPayment({
      tenantId: id,
      provider: input.provider,
      amount: input.amount,
      discount: input.discount,
      currency: input.currency,
      durationMonths: input.durationMonths,
      extendsPeriod: input.extendsPeriod,
      ...(input.paidAt ? { paidAt: new Date(input.paidAt) } : {}),
      description: input.description,
      ...(input.couponCode ? { couponCode: input.couponCode } : {}),
      ...(input.billingCycle ? { billingCycle: input.billingCycle } : {}),
      ...(input.switchToManual ? { switchToManual: true } : {}),
    });
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.saas_payment_manual_created',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: {
        paymentId: payment.id,
        provider: payment.provider,
        amount: payment.amount,
        durationMonths: input.durationMonths,
        periodEnd: payment.periodEnd,
        ...(input.couponCode ? { couponCode: input.couponCode, discount: payment.discount } : {}),
        ...(input.billingCycle ? { billingCycle: input.billingCycle } : {}),
        ...(input.switchToManual ? { switchedToManual: true } : {}),
        ...(payment.deduplicated ? { deduplicated: true } : {}),
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return payment;
  }

  /**
   * Pasa el tenant de Stripe a pago manual: cancela la suscripción en Stripe y
   * la desvincula (deja de cobrar), conservando el periodo ya pagado.
   */
  @RequireSuperadmin()
  @Post(':id/switch-to-manual')
  @HttpCode(HttpStatus.OK)
  async switchToManual(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    await this.saasBilling.switchToManualBilling(id);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.switched_to_manual_billing',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: {},
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return this.tenants.detail(id);
  }

  /**
   * Cambia el modo de cobro de la suscripción ('manual' | 'sepa'). Pasar a
   * 'sepa' exige que el tenant ya tenga un mandato SEPA activo (autoservicio
   * en `/settings/saas-billing`) — 400 `no_active_mandate` si no lo tiene.
   */
  @RequireSuperadmin()
  @Post(':id/billing-mode')
  @HttpCode(HttpStatus.OK)
  async setBillingMode(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SetBillingModeDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    await this.saasBilling.setBillingMode(id, body.mode);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.billing_mode_changed',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { mode: body.mode },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return this.tenants.detail(id);
  }

  /**
   * Mandato SEPA del tenant (soporte: solo lectura). Envuelto en `{mandate}`
   * — un handler de Nest que devuelve `null` en crudo manda un body VACÍO
   * (Express `isNil` trata `null` como `undefined`), no el JSON `null`.
   */
  @Get(':id/sepa-mandate')
  async getSepaMandate(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ mandate: PlatformSepaMandateDto | null }> {
    return { mandate: await this.sepaMandate.getMandate(id) };
  }

  /**
   * Todos los mandatos del tenant (también cancelados, sustituidos y
   * caducados): el deudor puede reclamar un adeudo hasta 13 meses después.
   */
  @Get(':id/sepa-mandates')
  async listSepaMandates(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PlatformSepaMandateDto[]> {
    return this.sepaMandate.listMandates(id);
  }

  /**
   * PDF del mandato firmado por el tenant (prueba ante una reclamación): el
   * vigente o uno anterior (`?mandateId=`). Lleva el IBAN completo: cada
   * descarga queda en el registro de acciones. Si el tenant está anonimizado
   * (prueba conservada 14 meses) exige `?reason=`.
   */
  @Get(':id/sepa-mandate/document')
  @RequireSuperadmin()
  async sepaMandateDocument(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('mandateId', new ParseUUIDPipe({ optional: true })) mandateId: string | undefined,
    @Query('reason') reason: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
    const { filename, pdf, retained } = await this.sepaMandate.mandatePdf(id, {
      ...(mandateId ? { mandateId } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
    });
    const meta = extractMeta(req);
    // Sin entrada en el registro no se entrega (lleva el IBAN).
    await this.audit.recordRequired({
      superAdminId: admin.sub,
      action: retained
        ? 'admin.tenant.sepa_mandate_evidence_viewed'
        : 'admin.tenant.sepa_mandate_document_downloaded',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: {
        ...(mandateId ? { mandateId } : {}),
        ...(cleanReason ? { reason: cleanReason } : {}),
        retained,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(pdf);
  }

  /**
   * Cancela el mandato del tenant (nunca lo crea el admin). Si la cuota se
   * domiciliaba, pasa a pago manual en el mismo paso y el adeudo que estuviera
   * en una remesa sin confirmar sale de ella.
   */
  @RequireSuperadmin()
  @Post(':id/sepa-mandate/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelSepaMandate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AdminCancelPlatformSepaMandateDto,
    @Req() req: Request,
  ): Promise<{ cancelled: true }> {
    const meta = extractMeta(req);
    const sub = await this.saasBilling.getBillingModeOf(id);
    if (sub === 'sepa') await this.saasBilling.setBillingMode(id, 'manual');
    await this.sepaMandate.cancelMandate(id, { by: 'admin', reason: body.reason });
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.sepa_mandate_cancelled',
      targetType: 'tenant',
      targetId: id,
      targetTenantId: id,
      changes: { reason: body.reason, movedToManual: sub === 'sepa' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return { cancelled: true };
  }

  @Get()
  async list(
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('tag') tag?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<AdminTenantsListResponseDto> {
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    return this.tenants.list({
      ...(search ? { search } : {}),
      ...(status ? { status } : {}),
      ...(tag ? { tag } : {}),
      ...(cursor ? { cursor } : {}),
      ...(parsedLimit && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
    });
  }

  /**
   * Etiquetas estratégicas en uso (para el selector de filtro/segmentación).
   * DECLARADA ANTES de `@Get(':id')` para no colisionar con el ParseUUIDPipe.
   */
  @Get('tags')
  async listTags(): Promise<string[]> {
    return this.tenants.listTags();
  }

  /**
   * En riesgo (retención): las secciones de `getAtRisk` más la cuota en juego,
   * quién lo lleva, el último contacto, las bajas programadas y los que no
   * renovarán. Es el único endpoint de la página; «Hoy» usa el servicio.
   */
  @Get('at-risk')
  async atRisk(): Promise<AdminAtRiskOverviewDto> {
    return this.atRiskOps.overview();
  }

  /** Todos los trials, ordenados por expiración (gestión/conversión). */
  @Get('trials')
  async trials(): Promise<AdminTrialDto[]> {
    return this.tenants.listTrials();
  }

  /**
   * Extiende el trial de VARIOS tenants a la vez (retención por lote).
   * DECLARADA ANTES de `@Get(':id')` y las rutas con param para no colisionar.
   */
  /** Etiquetas en bloque (declarada antes de las rutas con `:id`). */
  @Post('bulk-tags')
  @HttpCode(HttpStatus.OK)
  async bulkTags(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: AdminBulkTagsDto,
    @Req() req: Request,
  ): Promise<{ updated: number }> {
    const meta = extractMeta(req);
    return this.tenants.bulkTags(input, {
      superAdminId: admin.sub,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  @RequireSuperadmin()
  @Post('extend-trials')
  @HttpCode(HttpStatus.OK)
  async extendTrialsBatch(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: ExtendTrialsBatchDto,
    @Req() req: Request,
  ): Promise<ExtendTrialsBatchResultDto> {
    const meta = extractMeta(req);
    return this.tenants.extendTrialsBatch(input.tenantIds, {
      superAdminId: admin.sub,
      reason: input.reason ?? 'Extensión de trial por lote',
      days: input.days,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /**
   * Salud de un grupo de tenants (`segment`: `paying` —por defecto—, `trial`,
   * `unpaid` o `exempt`), de menor a mayor puntuación, con el recuento de cada
   * grupo. Las pruebas llevan su puntuación de activación.
   */
  @Get('health')
  async health(@Query('segment') segment?: string): Promise<AdminTenantsHealthDto> {
    const valid = (ADMIN_HEALTH_SEGMENTS as readonly string[]).includes(segment ?? '')
      ? (segment as AdminHealthSegment)
      : 'paying';
    return this.tenants.getTenantsHealthBySegment(valid);
  }

  /** Adopción de funciones y candidatos a subir de plan. */
  @Get('adoption')
  async adoption(): Promise<AdminAdoptionDto> {
    return this.tenants.getAdoption();
  }

  /** Cola de dominios propios (pendientes de activar + activos). */
  @Get('custom-domains')
  async customDomains(): Promise<AdminCustomDomainDto[]> {
    return this.domainsAdmin.list();
  }

  /**
   * Activa el dominio propio de un tenant (tras configurar NPM + SSL).
   * Es una palanca de plan (white-label = feature de pago) → superadmin-only,
   * como change-plan / features / add-ons (el rol `support` no la regala).
   */
  @RequireSuperadmin()
  @Post(':id/custom-domain/verify')
  @HttpCode(HttpStatus.OK)
  async verifyCustomDomain(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<AdminCustomDomainDto> {
    const meta = extractMeta(req);
    return this.domainsAdmin.verify(
      id,
      { superAdminId: admin.sub, ipAddress: meta.ipAddress, userAgent: meta.userAgent },
      VerifyCustomDomainSchema.safeParse(body ?? {}).data?.force === true,
    );
  }

  /** Desactiva el dominio propio de un tenant. Superadmin-only (ver verify). */
  @RequireSuperadmin()
  @Post(':id/custom-domain/revoke')
  @HttpCode(HttpStatus.OK)
  async revokeCustomDomain(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<AdminCustomDomainDto> {
    const meta = extractMeta(req);
    return this.domainsAdmin.revoke(id, {
      superAdminId: admin.sub,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  @Get(':id')
  async detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantDto> {
    return this.tenants.detail(id);
  }

  /** Historial unificado del tenant (paginado por fecha: `before` = ISO). */
  @Get(':id/timeline')
  timeline(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
    @Query('kinds') kinds?: string,
    @Query('q') q?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('actorId') actorId?: string,
  ): Promise<AdminTimelinePageDto> {
    const day = (v: string | undefined) => {
      if (!v) return undefined;
      const d = new Date(`${v.slice(0, 10)}T00:00:00.000Z`);
      if (Number.isNaN(d.getTime())) {
        throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida' });
      }
      return d;
    };
    const fromDate = day(from);
    const toDate = day(to);
    if (actorId && !/^[0-9a-f-]{36}$/i.test(actorId)) {
      throw new BadRequestException({ code: 'invalid_actor', message: 'Autor no válido' });
    }
    // `before` = «fecha|id» del último visto (o solo la fecha).
    const [beforeAt, beforeId] = (before ?? '').split('|');
    const beforeDate = beforeAt ? new Date(beforeAt) : undefined;
    if (beforeDate && Number.isNaN(beforeDate.getTime())) {
      throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida' });
    }
    const allowed = new Set<AdminTimelineKind>([
      'interaction',
      'admin_action',
      'impersonation',
      'payment',
      'invoice',
      'ticket',
      'email',
      'followup',
      'milestone',
    ]);
    const kindList = (kinds ?? '')
      .split(',')
      .filter((k): k is AdminTimelineKind => allowed.has(k as AdminTimelineKind));
    return this.timelineService.page(id, {
      ...(beforeDate ? { before: beforeDate } : {}),
      ...(beforeDate && beforeId ? { beforeId } : {}),
      ...(limit ? { limit: Number(limit) || 40 } : {}),
      ...(kindList.length ? { kinds: kindList } : {}),
      ...(q?.trim() ? { q: q.trim().slice(0, 100) } : {}),
      ...(fromDate ? { from: fromDate } : {}),
      ...(toDate ? { to: toDate } : {}),
      ...(actorId ? { actorId } : {}),
    });
  }

  /** Resumen de un vistazo para la cabecera de la ficha del tenant. */
  @Get(':id/summary')
  summary(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantSummaryDto> {
    return this.summaryService.get(id);
  }

  /** Health score de un tenant concreto (desglose por factor). */
  @Get(':id/health')
  async tenantHealth(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantHealthDto> {
    return this.tenants.getTenantHealth(id);
  }

  /** Usuarios (staff) del tenant — para el desglose de la card «Uso». */
  @AdminAuditRead('admin.tenant.users_viewed', 'tenant', { once: true })
  @Get(':id/users')
  async users(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantUserDto[]> {
    return this.tenants.listUsers(id);
  }

  /** Facturación del negocio del tenant (totales + serie mensual). */
  @Get(':id/invoicing')
  async invoicing(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantInvoicingDto> {
    return this.tenants.getInvoicing(id);
  }

  /** Inquilinos del tenant (desglose de la card «Uso»). */
  @AdminAuditRead('admin.tenant.customers_viewed', 'tenant', { once: true })
  @Get(':id/customers')
  async customers(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<AdminTenantCustomerDto[]> {
    // El documento de identidad entero solo lo ve el super admin.
    return this.tenants.listCustomers(id, { maskDocuments: admin.role !== 'superadmin' });
  }

  /** Locales del tenant (drill-down de la card «Uso»). */
  @Get(':id/facilities')
  async facilities(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<AdminTenantFacilityDto[]> {
    return this.tenants.listFacilities(id);
  }

  /** Trasteros de un local del tenant. */
  @Get(':id/facilities/:facilityId/units')
  async facilityUnits(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('facilityId', new ParseUUIDPipe()) facilityId: string,
  ): Promise<AdminTenantUnitDto[]> {
    return this.tenants.listUnits(id, facilityId);
  }

  @RequireSuperadmin()
  @Post(':id/suspend')
  @HttpCode(HttpStatus.OK)
  async suspend(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SuspendTenantDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.suspend(id, {
      superAdminId: admin.sub,
      reason: input.reason,
      churnReason: input.churnReason ?? null,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /** Reabre una cuenta dada de baja (queda en solo lectura hasta que pague). */
  @RequireSuperadmin()
  @Post(':id/reopen')
  @HttpCode(HttpStatus.OK)
  async reopen(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AdminTenantActionDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.reopen(id, {
      superAdminId: admin.sub,
      reason: input.reason,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  @RequireSuperadmin()
  @Post(':id/reactivate')
  @HttpCode(HttpStatus.OK)
  async reactivate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ReactivateTenantDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.reactivate(id, {
      superAdminId: admin.sub,
      reason: input.reason,
      forgivePeriod: input.forgivePeriod,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /** Finaliza el trial y pasa el tenant a `active` sin esperar a un pago. */
  @RequireSuperadmin()
  @Post(':id/end-trial')
  @HttpCode(HttpStatus.OK)
  async endTrial(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: AdminTenantActionDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.endTrial(id, {
      superAdminId: admin.sub,
      reason: input.reason,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /** Marca/desmarca el tenant como exento de facturación (cuenta interna). */
  @RequireSuperadmin()
  @Post(':id/billing-exempt')
  @HttpCode(HttpStatus.OK)
  async setBillingExempt(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetBillingExemptDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.setBillingExempt(id, input.exempt, {
      superAdminId: admin.sub,
      reason: input.reason ?? (input.exempt ? 'Cuenta exenta' : 'Fin de exención'),
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  @RequireSuperadmin()
  @Post(':id/extend-trial')
  @HttpCode(HttpStatus.OK)
  async extendTrial(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ExtendTrialDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.extendTrial(id, {
      superAdminId: admin.sub,
      reason: input.reason,
      days: input.days,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  @Get(':id/config')
  async getConfig(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantConfigDto> {
    return this.config.getConfig(id);
  }

  @Get(':id/onboarding')
  async getOnboarding(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminOnboardingDto> {
    return this.tenants.getOnboarding(id);
  }

  @Get(':id/features')
  async getFeatures(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminTenantFeaturesDto> {
    return this.tenants.getFeatures(id);
  }

  // Los feature overrides son la palanca de plan (habilitan/deshabilitan
  // funcionalidad de pago): igual que change-plan, solo superadmin, no `support`.
  @RequireSuperadmin()
  @Put(':id/features')
  @HttpCode(HttpStatus.OK)
  async setFeatures(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: SetTenantFeaturesDto,
    @Req() req: Request,
  ): Promise<AdminTenantFeaturesDto> {
    const meta = extractMeta(req);
    return this.tenants.setFeatures(id, {
      superAdminId: admin.sub,
      reason: 'feature_override',
      overrides: input.overrides,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  @Get(':id/change-plan-preview')
  async changePlanPreview(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('planSlug') planSlug: string,
  ): Promise<AdminChangePlanPreviewDto> {
    return this.tenants.changePlanPreview(id, planSlug);
  }

  @RequireSuperadmin()
  @Post(':id/change-plan')
  @HttpCode(HttpStatus.OK)
  async changePlan(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ChangePlanDto,
    @Req() req: Request,
  ): Promise<AdminTenantDto> {
    const meta = extractMeta(req);
    return this.tenants.changePlan(id, {
      superAdminId: admin.sub,
      planSlug: input.planSlug,
      reason: input.reason,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  /** Lo que borraría «Vaciar los datos de prueba» y lo que lo impide. */
  @RequireSuperadmin()
  @Get(':id/reset-preview')
  resetPreview(@Param('id', new ParseUUIDPipe()) id: string): Promise<TenantResetPreviewDto> {
    return this.resetService.preview(id);
  }

  /**
   * Vacía los datos de prueba (inquilinos, contratos, reservas, facturas,
   * cobros, ventas, gastos…) y conserva locales, trasteros, contactos y la
   * configuración. Hay que escribir el identificador del tenant.
   */
  @RequireSuperadmin()
  @Post(':id/reset-operational-data')
  @HttpCode(HttpStatus.OK)
  async resetOperationalData(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: TenantResetDto,
    @Req() req: Request,
  ): Promise<TenantResetResultDto> {
    const meta = extractMeta(req);
    return this.resetService.reset({
      tenantId: id,
      superAdminId: admin.sub,
      input,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /**
   * El rol `support` también entra, pero solo en solo lectura (con su motivo);
   * entrar con cambios es de un superadmin. Los comerciales no llegan aquí.
   */
  @Post(':id/impersonate')
  @HttpCode(HttpStatus.OK)
  async impersonate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: ImpersonateDto,
    @Req() req: Request,
  ): Promise<ImpersonationTokenDto> {
    if (admin.role !== 'superadmin' && !input.readOnly) {
      throw new ForbiddenException({
        code: 'insufficient_super_admin_role',
        message: 'Con el rol soporte solo se puede entrar en solo lectura',
      });
    }
    const meta = extractMeta(req);
    return this.impersonation.impersonate({
      superAdminId: admin.sub,
      tenantId: id,
      reason: input.reason,
      readOnly: input.readOnly,
      userId: input.userId,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }
}
