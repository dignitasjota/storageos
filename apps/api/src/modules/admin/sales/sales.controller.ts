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
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  AcknowledgeSalesSettlementSchema,
  CreateSalesAppointmentSchema,
  UpdateSalesAppointmentSchema,
  type SalesAppointmentDto,
  CreatePlatformLeadActivitySchema,
  CreatePlatformLeadFollowupSchema,
  CreateSalesProspectSchema,
  EnrollSalesCadenceSchema,
  MovePlatformLeadSchema,
  SalesArchiveLeadSchema,
  UpdateSalesArchiveSchema,
  RequestSalesConceptSchema,
  SalesAddonOfferSchema,
  SalesApprovalRequestSchema,
  SalesBulkLeadActionSchema,
  SalesCallOutcomeSchema,
  SalesClientsQuerySchema,
  SalesLeadsQuerySchema,
  type SalesBulkLeadResultDto,
  type SalesQueueDto,
  SalesClaimNoteSchema,
  SalesCreateTenantSchema,
  SalesExtendTrialSchema,
  SalesImportSchema,
  SalesSimulateQuoteSchema,
  SendAdminQuoteSchema,
  SendPlatformLeadEmailSchema,
  UpdatePlatformLeadFollowupSchema,
  UpdateSalesLeadSchema,
  UpdateSalesMeSchema,
  UpdateSalesProfileSchema,
  type AdminAddonOpportunityDto,
  type AdminApprovalRequestDto,
  type AdminQuoteDto,
  type ImpersonationTokenDto,
  type SalesDemoPortalLinkDto,
  type PlatformLeadFollowupDto,
  type SalesAccountDto,
  type SalesAccountSummaryDto,
  type SalesAddonClaimDto,
  type SalesCadenceDto,
  type SalesClientRowDto,
  type SalesCommissionsDto,
  type SalesDemoStatusDto,
  type SalesForecastDto,
  type SalesImportResultDto,
  type SalesLeadListDto,
  type SalesMaterialDto,
  type SalesOfferDto,
  type SalesRepProfileDto,
  type SalesSettlementDto,
  type SalesTargetDto,
  type SalesTemplateDto,
  type SalesTodayDto,
  type SuperAdminNotificationDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { Public } from '../../../common/decorators/public.decorator';
import { AdminAudit } from '../admin-audit.decorator';
import { AdminGuard } from '../admin.guard';
import { CurrentSuperAdmin, type AuthenticatedSuperAdmin } from '../current-super-admin.decorator';
import { SalesAccess } from '../require-superadmin.decorator';

import { SalesAccountsService } from './sales-accounts.service';
import { type AppointmentScope, SalesAppointmentsService } from './sales-appointments.service';
import { SalesAssignmentService } from './sales-assignment.service';
import { SalesCommissionsService } from './sales-commissions.service';
import { SalesContentService } from './sales-content.service';
import { SalesDemoService } from './sales-demo.service';
import { SalesInsightsService } from './sales-insights.service';
import { SalesNotifyService } from './sales-notify.service';
import { SalesPortfolioService } from './sales-portfolio.service';
import { SalesSellingService, type SalesCatalogDto } from './sales-selling.service';

import type { SalesActor } from './sales-common';
import type { Request, Response } from 'express';

class CreateProspectDto extends createZodDto(CreateSalesProspectSchema) {}
class UpdateLeadDto extends createZodDto(UpdateSalesLeadSchema) {}
class ProfileDto extends createZodDto(UpdateSalesProfileSchema) {}
class MoveDto extends createZodDto(MovePlatformLeadSchema) {}
class LoseDto extends createZodDto(SalesArchiveLeadSchema) {}
class ArchiveDto extends createZodDto(UpdateSalesArchiveSchema) {}
class ActivityDto extends createZodDto(CreatePlatformLeadActivitySchema) {}
class OutcomeDto extends createZodDto(SalesCallOutcomeSchema) {}
class FollowupDto extends createZodDto(CreatePlatformLeadFollowupSchema) {}
class UpdateFollowupDto extends createZodDto(UpdatePlatformLeadFollowupSchema) {}
class EmailDto extends createZodDto(SendPlatformLeadEmailSchema) {}
class CreateTenantDto extends createZodDto(SalesCreateTenantSchema) {}
class QuoteDto extends createZodDto(SendAdminQuoteSchema) {}
class SimulateDto extends createZodDto(SalesSimulateQuoteSchema) {}
class CadenceDto extends createZodDto(EnrollSalesCadenceSchema) {}
class AddonOfferDto extends createZodDto(SalesAddonOfferSchema) {}
class ExtendTrialDto extends createZodDto(SalesExtendTrialSchema) {}
class AcknowledgeDto extends createZodDto(AcknowledgeSalesSettlementSchema) {}
class ApprovalDto extends createZodDto(SalesApprovalRequestSchema) {}
class ClaimNoteDto extends createZodDto(SalesClaimNoteSchema) {}
class ConceptRequestDto extends createZodDto(RequestSalesConceptSchema) {}
class ImportDto extends createZodDto(SalesImportSchema) {}
class MeDto extends createZodDto(UpdateSalesMeSchema) {}
class AppointmentDto extends createZodDto(CreateSalesAppointmentSchema) {}
class UpdateAppointmentDto extends createZodDto(UpdateSalesAppointmentSchema) {}
class BulkDto extends createZodDto(SalesBulkLeadActionSchema) {}

/** Parámetros de una lista validados con su esquema (400 con el motivo si no). */
function parseQuery<T extends z.ZodTypeAny>(schema: T, query: Record<string, string>): z.infer<T> {
  const parsed = schema.safeParse(query ?? {});
  if (!parsed.success) {
    throw new BadRequestException({
      code: 'invalid_query',
      message: parsed.error.issues[0]?.message ?? 'Filtro no válido',
    });
  }
  return parsed.data;
}

const UUID_RE = /^[0-9a-f-]{36}$/i;

/**
 * Pantallas del comercial (`/admin/sales/*`). Todo se limita a su cartera: lo
 * de otro comercial responde 404. También las puede usar un super admin (con su
 * propia cartera); el rol soporte no.
 */
@Public()
@SalesAccess()
@UseGuards(AdminGuard)
@Controller('admin/sales')
export class SalesController {
  constructor(
    private readonly accounts: SalesAccountsService,
    private readonly selling: SalesSellingService,
    private readonly commissions: SalesCommissionsService,
    private readonly notify: SalesNotifyService,
    private readonly content: SalesContentService,
    private readonly demo: SalesDemoService,
    private readonly assignment: SalesAssignmentService,
    private readonly insights: SalesInsightsService,
    private readonly appointments: SalesAppointmentsService,
    private readonly portfolio: SalesPortfolioService,
  ) {}

  private actor(admin: AuthenticatedSuperAdmin, req: Request): SalesActor {
    if (admin.role !== 'sales' && admin.role !== 'superadmin') {
      throw new ForbiddenException({
        code: 'sales_only',
        message: 'Estas pantallas son de los comerciales',
      });
    }
    return {
      repId: admin.sub,
      ipAddress: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    };
  }

  // ------------------------------------------------------------ yo y «Hoy»

  @Get('me')
  me(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesRepProfileDto> {
    return this.accounts.me(this.actor(admin, req).repId);
  }

  @AdminAudit('admin.sales.profile_updated')
  @Patch('me')
  updateMe(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: MeDto,
  ): Promise<SalesRepProfileDto> {
    return this.accounts.updateMe(this.actor(admin, req).repId, body);
  }

  @Get('today')
  today(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesTodayDto> {
    return this.accounts.today(this.actor(admin, req).repId);
  }

  // ------------------------------------------------------------------ leads

  @Get('leads')
  leads(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Query() query: Record<string, string>,
  ): Promise<SalesLeadListDto> {
    const repId = this.actor(admin, req).repId;
    return this.portfolio.listLeads(repId, parseQuery(SalesLeadsQuerySchema, query));
  }

  /** «Por hacer»: lo que toca hoy, en orden y con su motivo. */
  @Get('queue')
  queue(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesQueueDto> {
    return this.portfolio.queue(this.actor(admin, req).repId);
  }

  /** La misma acción a varios de su cartera (cada uno por su lado). */
  @Post('leads/bulk')
  @HttpCode(HttpStatus.OK)
  bulk(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: BulkDto,
  ): Promise<SalesBulkLeadResultDto> {
    const actor = this.actor(admin, req);
    return this.portfolio.bulk(actor.repId, body, actor);
  }

  @Post('leads')
  createProspect(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: CreateProspectDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.createProspect(actor.repId, body, actor);
  }

  @Post('leads/import')
  @HttpCode(HttpStatus.OK)
  importProspects(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: ImportDto,
  ): Promise<SalesImportResultDto> {
    const actor = this.actor(admin, req);
    return this.accounts.importProspects(actor.repId, body, actor);
  }

  // ----------------------------------------------------------------- cuenta

  @Get('accounts/:leadId')
  account(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.account(actor.repId, leadId, actor);
  }

  @AdminAudit('admin.sales.lead_updated', 'platform_lead')
  @Patch('accounts/:leadId')
  updateLead(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: UpdateLeadDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.updateLead(actor.repId, leadId, body, actor);
  }

  @AdminAudit('admin.sales.account_profile_updated', 'platform_lead')
  @Put('accounts/:leadId/profile')
  profile(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: ProfileDto,
  ): Promise<SalesAccountDto> {
    return this.accounts.upsertProfile(this.actor(admin, req).repId, leadId, body);
  }

  @Post('accounts/:leadId/move')
  @HttpCode(HttpStatus.OK)
  move(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: MoveDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.move(actor.repId, leadId, body, actor);
  }

  @Post('accounts/:leadId/lose')
  @HttpCode(HttpStatus.OK)
  lose(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: LoseDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.lose(actor.repId, leadId, body, actor);
  }

  /** «Recuperar» un archivado: vuelve a su cartera activa con todo su historial. */
  @Post('accounts/:leadId/recover')
  @HttpCode(HttpStatus.OK)
  recover(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.recover(actor.repId, leadId, actor);
  }

  /** Fecha de volver a intentarlo o «No volver a contactar» de un archivado. */
  @Patch('accounts/:leadId/archive')
  updateArchive(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: ArchiveDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.updateArchive(actor.repId, leadId, body, actor);
  }

  @Post('accounts/:leadId/reopen')
  @HttpCode(HttpStatus.OK)
  reopen(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.reopen(actor.repId, leadId, actor);
  }

  @AdminAudit('admin.sales.activity_created', 'platform_lead')
  @Post('accounts/:leadId/activities')
  activity(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: ActivityDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.addActivity(actor.repId, leadId, body, actor);
  }

  @Post('accounts/:leadId/outcome')
  outcome(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: OutcomeDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.callOutcome(actor.repId, leadId, body, actor);
  }

  @Post('accounts/:leadId/followups')
  followup(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: FollowupDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.createFollowup(actor.repId, leadId, body, actor);
  }

  @AdminAudit('admin.sales.followup_updated', 'sales_followup')
  @Patch('followups/:id')
  updateFollowup(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateFollowupDto,
  ): Promise<PlatformLeadFollowupDto> {
    return this.accounts.updateFollowup(this.actor(admin, req).repId, id, body);
  }

  @AdminAudit('admin.sales.followup_deleted', 'sales_followup')
  @Delete('followups/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteFollowup(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.accounts.deleteFollowup(this.actor(admin, req).repId, id);
  }

  // ------------------------------------------------------------------ citas

  @Get('appointments')
  listAppointments(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Query('leadId') leadId?: string,
    @Query('scope') scope?: string,
  ): Promise<SalesAppointmentDto[]> {
    return this.appointments.listForRep(this.actor(admin, req).repId, {
      ...(leadId && UUID_RE.test(leadId) ? { leadId } : {}),
      ...(scope === 'upcoming' || scope === 'past' || scope === 'all'
        ? { scope: scope as AppointmentScope }
        : {}),
    });
  }

  @AdminAudit('admin.sales.appointment_created', 'platform_lead')
  @Post('accounts/:leadId/appointments')
  createAppointment(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: AppointmentDto,
  ): Promise<SalesAppointmentDto> {
    return this.appointments.createByRep(this.actor(admin, req).repId, leadId, body);
  }

  @AdminAudit('admin.sales.appointment_updated', 'sales_appointment')
  @Patch('appointments/:id')
  updateAppointment(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateAppointmentDto,
  ): Promise<SalesAppointmentDto> {
    return this.appointments.updateByRep(this.actor(admin, req).repId, id, body);
  }

  @AdminAudit('admin.sales.appointment_deleted', 'sales_appointment')
  @Delete('appointments/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteAppointment(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.appointments.deleteByRep(this.actor(admin, req).repId, id);
  }

  @Post('accounts/:leadId/email')
  email(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: EmailDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.sendEmail(actor.repId, leadId, body, actor);
  }

  @Post('accounts/:leadId/registration-link')
  registrationLink(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.sendRegistrationLink(actor.repId, leadId, actor);
  }

  @Post('accounts/:leadId/create-tenant')
  createTenant(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: CreateTenantDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.createTenant(actor.repId, leadId, body, actor);
  }

  @Post('accounts/:leadId/quote')
  quote(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: QuoteDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.selling.sendQuote(actor.repId, leadId, body, actor);
  }

  @AdminAudit('admin.sales.cadence_enrolled', 'platform_lead', { values: true })
  @Post('accounts/:leadId/cadence')
  enroll(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Body() body: CadenceDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.accounts.enrollCadence(actor.repId, leadId, body.cadenceId, actor);
  }

  @AdminAudit('admin.sales.cadence_stopped', 'platform_lead')
  @Delete('accounts/:leadId/cadence')
  stopCadence(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
  ): Promise<SalesAccountDto> {
    return this.accounts.stopCadence(this.actor(admin, req).repId, leadId);
  }

  @Get('accounts/:leadId/summary')
  summary(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('leadId', new ParseUUIDPipe()) leadId: string,
    @Query('ai') ai?: string,
  ): Promise<SalesAccountSummaryDto> {
    return this.accounts.summary(this.actor(admin, req).repId, leadId, ai === '1' || ai === 'true');
  }

  // --------------------------------------------------------------- clientes

  @Get('clients')
  clients(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Query() query: Record<string, string>,
  ): Promise<SalesClientRowDto[]> {
    const { opportunities, ...rest } = query;
    return this.accounts.listClients(this.actor(admin, req).repId, {
      ...parseQuery(SalesClientsQuerySchema, rest),
      withOpportunities: opportunities === '1' || opportunities === 'true',
    });
  }

  @Post('clients/:tenantId/addon-offer')
  addonOffer(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() body: AddonOfferDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.selling.addonOffer(actor.repId, tenantId, body, actor);
  }

  @Post('clients/:tenantId/extend-trial')
  extendTrial(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() body: ExtendTrialDto,
  ): Promise<SalesAccountDto> {
    const actor = this.actor(admin, req);
    return this.selling.extendTrial(actor.repId, tenantId, body, actor);
  }

  // ------------------------------------------------------------------ vender

  @Get('catalog')
  catalog(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesCatalogDto> {
    this.actor(admin, req);
    return this.selling.catalog();
  }

  @Post('quote')
  @HttpCode(HttpStatus.OK)
  async simulate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: SimulateDto,
  ): Promise<AdminQuoteDto> {
    const actor = this.actor(admin, req);
    const { tenantId, ...input } = body;
    if (tenantId) await this.assignment.clientOf(actor.repId, tenantId);
    return this.selling.simulate(input, tenantId ?? null);
  }

  @Get('offers')
  offers(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesOfferDto[]> {
    return this.selling.offers(this.actor(admin, req).repId);
  }

  @Get('opportunities')
  opportunities(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminAddonOpportunityDto[]> {
    return this.selling.opportunities(this.actor(admin, req).repId);
  }

  @Get('approvals')
  approvals(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminApprovalRequestDto[]> {
    return this.selling.myApprovals(this.actor(admin, req).repId);
  }

  @Post('approvals')
  requestApproval(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: ApprovalDto,
  ): Promise<AdminApprovalRequestDto> {
    const actor = this.actor(admin, req);
    return this.selling.requestApproval(actor.repId, body, actor);
  }

  // ------------------------------------------------------------- resultados

  @Get('claims')
  claims(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesAddonClaimDto[]> {
    return this.selling.claims(this.actor(admin, req).repId);
  }

  @AdminAudit('admin.sales.claim_note_updated')
  @Put('claims/:id/note')
  claimNote(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ClaimNoteDto,
  ): Promise<SalesAddonClaimDto[]> {
    return this.commissions.setClaimNote(this.actor(admin, req).repId, id, body.repNote);
  }

  @Get('commissions')
  commissionsView(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesCommissionsDto> {
    return this.commissions.view(this.actor(admin, req).repId);
  }

  @AdminAudit('admin.sales.concept_requested', undefined, { values: true })
  @Post('commissions/concepts')
  requestConcept(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Body() body: ConceptRequestDto,
  ): Promise<SalesCommissionsDto> {
    return this.commissions.requestConcept(this.actor(admin, req).repId, body);
  }

  @Get('settlements')
  settlements(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesSettlementDto[]> {
    return this.commissions.settlements(this.actor(admin, req).repId);
  }

  /** Confirma que ha recibido la liquidación (en efectivo). */
  @AdminAudit('admin.sales.settlement_received')
  @Post('settlements/:id/received')
  @HttpCode(HttpStatus.OK)
  settlementReceived(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AcknowledgeDto,
  ): Promise<SalesSettlementDto> {
    return this.commissions.acknowledgeSettlement(this.actor(admin, req).repId, id, body.note);
  }

  /** Justificante en PDF de una liquidación suya. */
  @Get('settlements/:id/receipt')
  async settlementReceipt(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<StreamableFile> {
    const pdf = await this.commissions.settlementReceiptPdf(id, this.actor(admin, req).repId);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="liquidacion-${id.slice(0, 8)}.pdf"`,
    );
    return new StreamableFile(pdf, { type: 'application/pdf' });
  }

  /** Lo que cobrará por el % de sus clientes los próximos meses. */
  @Get('forecast')
  forecast(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesForecastDto> {
    return this.insights.forecast(this.actor(admin, req).repId);
  }

  @Get('targets')
  targets(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesTargetDto[]> {
    return this.commissions.targets(this.actor(admin, req).repId);
  }

  // ------------------------------------------------------------ herramientas

  @Get('materials')
  materials(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesMaterialDto[]> {
    this.actor(admin, req);
    return this.content.materials();
  }

  @Get('materials/:id/download')
  materialDownload(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ url: string }> {
    this.actor(admin, req);
    return this.content.materialDownloadUrl(id);
  }

  @Get('templates')
  templates(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesTemplateDto[]> {
    this.actor(admin, req);
    return this.content.templates(true);
  }

  @Get('cadences')
  cadences(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesCadenceDto[]> {
    this.actor(admin, req);
    return this.content.cadences(true);
  }

  @Get('demo')
  demoStatus(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesDemoStatusDto> {
    this.actor(admin, req);
    return this.demo.status();
  }

  @Post('demo/open')
  @HttpCode(HttpStatus.OK)
  openDemo(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<ImpersonationTokenDto> {
    const actor = this.actor(admin, req);
    return this.demo.open(actor.repId, actor);
  }

  /** Área de clientes de la inquilina de la demo (enlace de un solo uso). */
  @Post('demo/portal')
  @HttpCode(HttpStatus.OK)
  openDemoPortal(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<SalesDemoPortalLinkDto> {
    return this.demo.openPortal(this.actor(admin, req).repId);
  }

  // ---------------------------------------------------------------- avisos

  @Get('notifications')
  notifications(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Query('cursor') cursor?: string,
    @Query('unread') unread?: string,
  ): Promise<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }> {
    const repId = this.actor(admin, req).repId;
    return this.notify.page(repId, {
      ...(cursor && UUID_RE.test(cursor) ? { cursor } : {}),
      unread: unread === 'true',
    });
  }

  @Get('notifications/unread-count')
  unreadCount(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<{ count: number }> {
    return this.notify.unreadCount(this.actor(admin, req).repId);
  }

  @Post('notifications/:id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.notify.markRead(this.actor(admin, req).repId, id);
  }

  @Post('notifications/read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markAllRead(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<void> {
    await this.notify.markAllRead(this.actor(admin, req).repId);
  }
}
