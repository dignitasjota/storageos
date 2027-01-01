import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  Req,
  UnauthorizedException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AcceptGeneralTermsSchema,
  type GeneralTermsToAcceptDto,
  PortalJoinWaitlistSchema,
  type PortalWaitlistDto,
  type GoCardlessMandateStartDto,
  type PortalAccessCredentialDto,
  type PortalAccessLogDto,
  PortalConsumeMagicLinkSchema,
  PortalLoginPasswordSchema,
  PortalSetPasswordSchema,
  PortalRenewSessionSchema,
  PortalSecurityCodeSchema,
  PortalResetPasswordSchema,
  PortalGoCardlessMandateCompleteSchema,
  PortalGoCardlessMandateStartSchema,
  type PaymentMethodDto,
  type BrowserPurchaseDto,
  type PortalChargeResultDto,
  type PortalAnnexDto,
  type PortalContractDto,
  PortalPastContractDto,
  PortalAdvanceOptionDto,
  PortalAdvanceSchema,
  PortalContractDetailDto,
  PortalMoveOutPreviewDto,
  PortalRenewalRequestSchema,
  type PortalPendingSignatureDto,
  type PortalSignLinkDto,
  type PortalDownloadDto,
  type PortalFacilityDto,
  type PortalIncidentDto,
  PortalBuyNightPassSchema,
  PortalCreateExtraAccessSchema,
  type PortalInvoiceDto,
  type PortalNightPassDto,
  type PortalNightPassInfoDto,
  type PortalPaymentDto,
  type PortalProfileDto,
  PortalPurchaseSchema,
  PortalSetInsuranceSchema,
  PortalUpdateProfileSchema,
  SendCustomerMessageSchema,
  MessageAttachmentUploadSchema,
  type MessageAttachmentUploadDto,
  OpsFileUploadSchema,
  type CustomerDocumentDto,
  type CustomerDocumentUploadDto,
  type CustomerMessageDto,
  type FaqEntryDto,
  PortalAiChatSchema,
  type PortalAiChatResultDto,
  type PortalDoorDto,
  type PortalOpenDoorResultDto,
  RegisterCustomerDocumentSchema,
  RequestCustomerDocumentUploadSchema,
  type InsurancePlanDto,
  type ProductDto,
  type ProductSaleDto,
  type PortalReferralDto,
  PortalRegisterPaymentMethodSchema,
  PortalReportIncidentSchema,
  PortalIncidentReplySchema,
  PortalAccessHelpSchema,
  type PortalFacilityNoticeDto,
  type PortalMessageHoursDto,
  PortalRequestMagicLinkSchema,
  type PortalSessionDto,
  type PortalUnitChangeRequestDto,
  type PortalFacilityPlanDto,
  PortalUnitChangeRequestSchema,
  PortalUnitRequestSchema,
  PortalBookUnitSchema,
  PortalUnitQuoteSchema,
  RespondUnitChangeSchema,
  type FirstPaymentQuoteDto,
  type AvailableUnitDto,
  type PortalUnitRequestDto,
  type PortalBookUnitResultDto,
  type PushPublicKeyDto,
  PushSubscribeSchema,
  PushUnsubscribeSchema,
  type RedsysRedirectDto,
  PortalChargeInvoiceSchema,
  RedsysRedirectRequestSchema,
  RequestMoveOutSchema,
  type SetupIntentResponseDto,
  PortalInterestSchema,
  type PortalAccountDto,
  type PortalNoticeDto,
  type PortalOfferDto,
  PortalRespondOfferSchema,
  PortalOfflinePaymentSchema,
  type PortalOfflinePaymentResultDto,
  type PortalDemoCardPaymentResultDto,
  type PortalPaymentOptionsDto,
  CustomerAuthorizedPersonSchema,
  type CustomerAuthorizedPersonDto,
  PortalVisitorPassSchema,
  type PortalContractTermsDto,
  type PortalAnnualInvoicesDto,
  PortalEmailChangeConfirmSchema,
  PortalEmailChangeSchema,
  PortalPreferencesSchema,
  type PortalPreferencesDto,
  messageAttachmentsOf,
  RequestPickupSchema,
  type PortalCollectionsCaseDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import {
  ThrottleChat,
  ThrottleLogin,
  ThrottlePortalAction,
  ThrottlePayment,
  ThrottleRegister,
} from '../../common/decorators/throttle-presets';
import { respondThenRun } from '../../common/security/respond-then-run';
import { AccessCredentialsService } from '../access/access-credentials.service';
import { AccessVerifyService } from '../access/access-verify.service';
import { AiService } from '../ai/ai.service';
import { CollectionsExtrasService } from '../collections/collections-extras.service';
import { ContractsService } from '../contracts/contracts.service';
import { PreOpeningService } from '../contracts/pre-opening.service';
import { WithdrawalService } from '../contracts/withdrawal.service';
import { CustomerMessagesService } from '../customer-messages/customer-messages.service';
import { CustomerAuthorizedPersonsService } from '../customers/customer-authorized-persons.service';
import { CustomerDocumentsService } from '../customers/customer-documents.service';
import { FaqService } from '../faq/faq.service';
import { GeneralTermsService } from '../landing/general-terms.service';
import { ContractAnnexesService } from '../move-in/contract-annexes.service';
import { SignaturesService } from '../move-in/signatures.service';
import { NotificationsService } from '../notifications/notifications.service';
import { IncidentsService } from '../operations/incidents.service';
import { CustomerOffersService } from '../opportunities/customer-offers.service';
import { OpportunitiesService } from '../opportunities/opportunities.service';
import { RedsysService } from '../payments/redsys/redsys.service';
import { PushService } from '../push/push.service';
import { realtimeChannels, RealtimeService } from '../realtime/realtime.service';
import { ReferralsService } from '../referrals/referrals.service';
import { RetentionService } from '../retention/retention.service';
import { UnitChangesService } from '../unit-changes/unit-changes.service';
import { UnitRequestsService } from '../unit-requests/unit-requests.service';
import { WaitlistService } from '../waitlist/waitlist.service';

import { DemoCardPaymentService } from './demo-card-payment.service';
import { NightPassService } from './night-pass.service';
import { OfflinePaymentsService } from './offline-payments.service';
import { PortalAccountService } from './portal-account.service';
import { PortalContractToolsService } from './portal-contract-tools.service';
import { PortalInvoiceExportService } from './portal-invoice-export.service';
import { PortalService } from './portal.service';

import type { ContractWithdrawalDto, PreOpeningCancelPreviewDto } from '@storageos/shared';
import type { Request, Response } from 'express';

class PortalRequestMagicLinkDto extends createZodDto(PortalRequestMagicLinkSchema) {}
class PortalJoinWaitlistDto extends createZodDto(PortalJoinWaitlistSchema) {}
class PortalConsumeMagicLinkDto extends createZodDto(PortalConsumeMagicLinkSchema) {}
class PortalLoginPasswordDto extends createZodDto(PortalLoginPasswordSchema) {}
class PortalSetPasswordDto extends createZodDto(PortalSetPasswordSchema) {}
class PortalResetPasswordDto extends createZodDto(PortalResetPasswordSchema) {}
class PortalRenewSessionDto extends createZodDto(PortalRenewSessionSchema) {}
class PortalRegisterPaymentMethodDto extends createZodDto(PortalRegisterPaymentMethodSchema) {}
class PortalGoCardlessMandateStartDto extends createZodDto(PortalGoCardlessMandateStartSchema) {}
class PortalGoCardlessMandateCompleteDto extends createZodDto(
  PortalGoCardlessMandateCompleteSchema,
) {}
class RequestMoveOutDto extends createZodDto(RequestMoveOutSchema) {}
class PortalReportIncidentDto extends createZodDto(PortalReportIncidentSchema) {}
class PortalIncidentReplyDto extends createZodDto(PortalIncidentReplySchema) {}
class PortalAccessHelpDto extends createZodDto(PortalAccessHelpSchema) {}
class PortalOpsFileUploadDto extends createZodDto(OpsFileUploadSchema) {}
class PortalAiChatDto extends createZodDto(PortalAiChatSchema) {}
class PortalUpdateProfileDto extends createZodDto(PortalUpdateProfileSchema) {}
class PortalSetInsuranceDto extends createZodDto(PortalSetInsuranceSchema) {}
class PortalPurchaseDto extends createZodDto(PortalPurchaseSchema) {}
class RedsysRedirectBody extends createZodDto(RedsysRedirectRequestSchema) {}
class AcceptGeneralTermsBody extends createZodDto(AcceptGeneralTermsSchema) {}
class PortalSendMessageDto extends createZodDto(SendCustomerMessageSchema) {}
class PortalMessageAttachmentUploadDto extends createZodDto(MessageAttachmentUploadSchema) {}
class RequestDocumentUploadDto extends createZodDto(RequestCustomerDocumentUploadSchema) {}
class RegisterDocumentDto extends createZodDto(RegisterCustomerDocumentSchema) {}
class PortalCreateExtraAccessDto extends createZodDto(PortalCreateExtraAccessSchema) {}
class PushSubscribeDto extends createZodDto(PushSubscribeSchema) {}
class PushUnsubscribeDto extends createZodDto(PushUnsubscribeSchema) {}
class PortalUnitChangeRequestDto2 extends createZodDto(PortalUnitChangeRequestSchema) {}
class PortalUnitRequestDto2 extends createZodDto(PortalUnitRequestSchema) {}
class PortalBookUnitDto2 extends createZodDto(PortalBookUnitSchema) {}
class PortalUnitQuoteDto extends createZodDto(PortalUnitQuoteSchema) {}
class PortalOfflinePaymentDto extends createZodDto(PortalOfflinePaymentSchema) {}
class PortalAuthorizedPersonDto extends createZodDto(CustomerAuthorizedPersonSchema) {}
class PortalVisitorPassDto extends createZodDto(PortalVisitorPassSchema) {}
class PortalEmailChangeDto extends createZodDto(PortalEmailChangeSchema) {}
class PortalSecurityCodeDto extends createZodDto(PortalSecurityCodeSchema) {}
class PortalPreferencesBodyDto extends createZodDto(PortalPreferencesSchema) {}
class PortalEmailChangeConfirmDto extends createZodDto(PortalEmailChangeConfirmSchema) {}

/** IP y navegador de quien llama, para los bloqueos y los eventos de seguridad. */
function requestMeta(req: Request): { ipAddress?: string; userAgent?: string } {
  const userAgent = req.headers['user-agent'];
  return {
    ...(req.ip ? { ipAddress: req.ip } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

class PortalRenewalRequestDto extends createZodDto(PortalRenewalRequestSchema) {}
class PortalAdvanceDto extends createZodDto(PortalAdvanceSchema) {}

class RespondUnitChangeDto extends createZodDto(RespondUnitChangeSchema) {}

@Controller('portal')
export class PortalController {
  private readonly logger = new Logger(PortalController.name);

  constructor(
    private readonly portal: PortalService,
    private readonly account: PortalAccountService,
    private readonly redsys: RedsysService,
    private readonly access: AccessCredentialsService,
    private readonly referrals: ReferralsService,
    private readonly contracts: ContractsService,
    private readonly incidents: IncidentsService,
    private readonly push: PushService,
    private readonly unitChanges: UnitChangesService,
    private readonly unitRequests: UnitRequestsService,
    private readonly waitlist: WaitlistService,
    private readonly signatures: SignaturesService,
    private readonly annexes: ContractAnnexesService,
    private readonly nightPass: NightPassService,
    private readonly messages: CustomerMessagesService,
    private readonly faq: FaqService,
    private readonly opportunities: OpportunitiesService,
    private readonly offers: CustomerOffersService,
    private readonly documents: CustomerDocumentsService,
    private readonly retention: RetentionService,
    private readonly ai: AiService,
    private readonly accessVerify: AccessVerifyService,
    private readonly preOpening: PreOpeningService,
    private readonly withdrawal: WithdrawalService,
    private readonly offline: OfflinePaymentsService,
    private readonly authorized: CustomerAuthorizedPersonsService,
    private readonly notifications: NotificationsService,
    private readonly invoiceExport: PortalInvoiceExportService,
    private readonly generalTerms: GeneralTermsService,
    private readonly realtime: RealtimeService,
    private readonly collections: CollectionsExtrasService,
    private readonly demoCard: DemoCardPaymentService,
    private readonly contractTools: PortalContractToolsService,
  ) {}

  // Envía un email (magic link) — mismo preset que el homólogo de staff
  // (`resend-verification`/`password/forgot` en AuthController): 3/hora, no
  // 5/min, para no dejar un vector de email-bombing dirigido a un inquilino.
  @Public()
  @ThrottleRegister()
  @Post('login/request')
  @HttpCode(HttpStatus.NO_CONTENT)
  async requestLink(@Body() input: PortalRequestMagicLinkDto, @Req() req: Request): Promise<void> {
    const meta = requestMeta(req);
    respondThenRun(this.logger, 'portal-magic-link', () =>
      this.portal.requestMagicLink(input, meta),
    );
  }

  @Public()
  @ThrottleLogin()
  @Post('login/consume')
  @HttpCode(HttpStatus.OK)
  async consume(
    @Body() input: PortalConsumeMagicLinkDto,
    @Req() req: Request,
  ): Promise<PortalSessionDto> {
    return this.portal.consumeMagicLink(input.token, input.installedApp ?? false, requestMeta(req));
  }

  /** Login por email + contraseña (opt-in; el inquilino la fija desde el portal). */
  @Public()
  @ThrottleLogin()
  @Post('login/password')
  @HttpCode(HttpStatus.OK)
  async loginPassword(
    @Body() input: PortalLoginPasswordDto,
    @Req() req: Request,
  ): Promise<PortalSessionDto> {
    return this.portal.loginWithPassword(input, requestMeta(req));
  }

  /** El inquilino fija/cambia su contraseña de portal (requiere sesión activa). */
  @Public()
  @ThrottleLogin()
  @Post('me/password')
  @HttpCode(HttpStatus.OK)
  async setPassword(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalSetPasswordDto,
  ): Promise<PortalSessionDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    // Devuelve una sesión NUEVA: el cambio cierra las demás sesiones (y la
    // actual, cuyo token queda con la versión anterior).
    return this.portal.setMyPassword(tenantId, customerId, input);
  }

  /** Código al email de la ficha para poner contraseña o cambiar de email. */
  @Public()
  @ThrottleLogin()
  @Post('me/security-code')
  @HttpCode(HttpStatus.NO_CONTENT)
  async sendSecurityCode(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalSecurityCodeDto,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.portal.sendSecurityCode(tenantId, customerId, input.purpose);
  }

  /**
   * Sesión nueva para quien ya tiene una válida: la app instalada la pide al
   * abrirse para que no caduque mientras la use.
   */
  @Public()
  @ThrottleLogin()
  @Post('me/session/renew')
  @HttpCode(HttpStatus.OK)
  async renewSession(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalRenewSessionDto,
  ): Promise<PortalSessionDto> {
    const { customerId, tenantId, authTime } = await this.requirePortalSession(auth, {
      whileHeld: true,
    });
    return this.portal.renewSession(tenantId, customerId, input.installedApp ?? false, authTime);
  }

  /** Cambiar el email de acceso: comprueba quién es y envía el enlace al nuevo. */
  @Public()
  @ThrottleRegister()
  @Post('me/email-change')
  @HttpCode(HttpStatus.NO_CONTENT)
  async requestEmailChange(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalEmailChangeDto,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.portal.requestEmailChange(tenantId, customerId, input);
  }

  /** Confirmar el email nuevo con el enlace (no hace falta sesión). */
  @Public()
  @ThrottleLogin()
  @Post('email-change/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmEmailChange(@Body() input: PortalEmailChangeConfirmDto): Promise<{ email: string }> {
    return this.portal.confirmEmailChange(input.token);
  }

  /** Cierra la sesión de este dispositivo en el servidor. */
  @Public()
  @Post('me/logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Headers('authorization') auth: string | undefined): Promise<void> {
    if (auth?.startsWith('Bearer ')) await this.portal.closeSession(auth.slice('Bearer '.length));
  }

  /** Cierra la sesión en todos sus dispositivos (también en este). */
  @Public()
  @ThrottleLogin()
  @Post('me/sessions/close-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async closeAllSessions(@Headers('authorization') auth: string | undefined): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.portal.closeAllSessions(tenantId, customerId);
  }

  /** Solicitar un enlace de restablecimiento de contraseña por email (204 silencioso). */
  // Mismo motivo que `login/request`: envía email, se alinea al preset de
  // recuperación de cuenta del staff (3/hora) en vez del de login (5/min).
  @Public()
  @ThrottleRegister()
  @Post('login/forgot')
  @HttpCode(HttpStatus.NO_CONTENT)
  async forgotPassword(
    @Body() input: PortalRequestMagicLinkDto,
    @Req() req: Request,
  ): Promise<void> {
    const meta = requestMeta(req);
    respondThenRun(this.logger, 'portal-password-forgot', () =>
      this.portal.requestPasswordReset(input, meta),
    );
  }

  /** Fijar la nueva contraseña con el token del email → sesión (auto-login). */
  @Public()
  @ThrottleLogin()
  @Post('login/reset')
  @HttpCode(HttpStatus.OK)
  async resetPassword(
    @Body() input: PortalResetPasswordDto,
    @Req() req: Request,
  ): Promise<PortalSessionDto> {
    return this.portal.resetPassword(
      input.token,
      input.password,
      input.installedApp ?? false,
      requestMeta(req),
    );
  }

  /** Avisos que el negocio le ha enviado por correo. */
  @Public()
  @Get('me/notices')
  async myNotices(@Headers('authorization') auth: string | undefined): Promise<PortalNoticeDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listMyNotices(tenantId, customerId);
  }

  /** Quita un método de pago guardado. */
  @Public()
  @Delete('me/payment-methods/:id')
  @ThrottleLogin()
  async removeMyPaymentMethod(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PaymentMethodDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.removeMyPaymentMethod(tenantId, customerId, id);
  }

  /** Lo marca como el método con el que se cobra. */
  @Public()
  @Post('me/payment-methods/:id/default')
  @HttpCode(HttpStatus.OK)
  @ThrottleLogin()
  async setMyDefaultPaymentMethod(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PaymentMethodDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.setMyDefaultPaymentMethod(tenantId, customerId, id);
  }

  /** «Mi cuenta»: lo que paga al mes, cómo, el próximo cargo y lo que debe. */
  @Public()
  @Get('me/account')
  async myAccount(@Headers('authorization') auth: string | undefined): Promise<PortalAccountDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const [card, gocardless] = await Promise.all([
      this.portal.cardPaymentsAvailable(tenantId),
      this.portal.isGoCardlessEnabled(tenantId),
    ]);
    const [account, bookingUrl] = await Promise.all([
      this.account.account(tenantId, customerId, card || gocardless),
      this.portal.bookingUrl(tenantId),
    ]);
    return { ...account, bookingUrl };
  }

  @Public()
  @Get('me/invoices')
  async myInvoices(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalInvoiceDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listMyInvoices(tenantId, customerId);
  }

  /** Las facturas de un año en un ZIP (resumen CSV + PDF), para su asesoría. */
  @Public()
  @ThrottleLogin()
  @Get('me/invoices/annual')
  async myAnnualInvoices(
    @Headers('authorization') auth: string | undefined,
    @Query('year') year: string | undefined,
  ): Promise<PortalAnnualInvoicesDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.invoiceExport.annual(tenantId, customerId, Number(year));
  }

  /** URL temporal para descargar el PDF de una factura del inquilino. */
  @Public()
  @Get('me/invoices/:id/signed-pdf')
  async myInvoicePdf(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalDownloadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.getMyInvoicePdf(tenantId, customerId, id);
  }

  /**
   * El inquilino miró una opción (seguro, otro trastero, uno mayor, pase
   * nocturno) sin contratarla: señal para el equipo. Nunca falla al cliente.
   */
  /** Sus expedientes de impago abiertos (para pedir cita y retirar sus bienes). */
  @Public()
  @Get('me/collections')
  async myCollections(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalCollectionsCaseDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.collections.portalCases(tenantId, customerId);
  }

  /** Pide cita para retirar sus bienes. */
  @Public()
  @Post('me/collections/:id/pickup')
  @HttpCode(HttpStatus.OK)
  @ThrottleLogin()
  async requestPickup(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<PortalCollectionsCaseDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const parsed = RequestPickupSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_pickup',
        message: 'Elige un día para la cita',
      });
    }
    await this.collections.requestPickup(tenantId, customerId, id, parsed.data);
    return this.collections.portalCases(tenantId, customerId);
  }

  /** Propuestas del negocio para el inquilino («Ofertas para ti»). */
  @Public()
  @Get('me/offers')
  async myOffers(@Headers('authorization') auth: string | undefined): Promise<PortalOfferDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.offers.listForPortal(tenantId, customerId);
  }

  /** «Me interesa» (avisa al equipo) o «No, gracias». */
  @Public()
  @Post('me/offers/:id/respond')
  @HttpCode(HttpStatus.OK)
  @ThrottleLogin()
  async respondOffer(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<PortalOfferDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const parsed = PortalRespondOfferSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_response', message: 'Respuesta no válida' });
    }
    return this.offers.respond(tenantId, customerId, id, parsed.data);
  }

  @Public()
  @Post('me/interest')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ThrottleLogin()
  async interest(
    @Headers('authorization') auth: string | undefined,
    @Body() body: unknown,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const parsed = PortalInterestSchema.safeParse(body ?? {});
    if (!parsed.success) return;
    await this.opportunities
      .recordInterest(tenantId, customerId, parsed.data)
      .catch(() => undefined);
  }

  /** Centro de ayuda: preguntas frecuentes publicadas del negocio. */
  @Public()
  @Get('me/faq')
  async myFaq(@Headers('authorization') auth: string | undefined): Promise<FaqEntryDto[]> {
    const { tenantId } = await this.requirePortalSession(auth);
    return this.faq.listPublished(tenantId);
  }

  /** ¿El asistente virtual está disponible para este inquilino? */
  @Public()
  @Get('me/ai-enabled')
  async myAiEnabled(
    @Headers('authorization') auth: string | undefined,
  ): Promise<{ enabled: boolean }> {
    const { tenantId } = await this.requirePortalSession(auth);
    return { enabled: await this.ai.isAiEnabled(tenantId) };
  }

  /** Chatbot de autoservicio del portal: responde con la FAQ + los datos del inquilino. */
  @Public()
  @ThrottleLogin()
  @Post('me/ai-chat')
  async myAiChat(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalAiChatDto,
  ): Promise<PortalAiChatResultDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const context = await this.assistantContext(tenantId, customerId).catch(() => undefined);
    return this.ai.portalAnswer({
      tenantId,
      customerId,
      input: body,
      ...(context ? { context } : {}),
    });
  }

  /** Lo que el asistente necesita para contestar por el local, el cobro y el acceso. */
  private async assistantContext(tenantId: string, customerId: string): Promise<string> {
    const [facilities, account, cut] = await Promise.all([
      this.portal.listMyFacilities(tenantId, customerId),
      this.account.account(tenantId, customerId, false),
      this.access.isCutForDebt(tenantId, customerId),
    ]);
    const days = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
    const keys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
    const lines = facilities.map((f) => {
      const hours = f.openingHours
        ? keys
            .map((k, i) => {
              const d = f.openingHours![k];
              return d
                ? `${days[i]} ${d.open}-${d.close}${d.open2 ? ` y ${d.open2}-${d.close2}` : ''}`
                : `${days[i]} cerrado`;
            })
            .join(', ')
        : 'sin horario publicado';
      const access = f.accessCurfewEnabled
        ? `no se puede entrar de ${f.accessCurfewStart} a ${f.accessCurfewEnd}`
        : 'se puede entrar a cualquier hora';
      const where = [f.address, f.postalCode, f.city].filter(Boolean).join(', ');
      return `- ${f.name}: ${where || 'sin dirección'}. Teléfono: ${f.contactPhone ?? 'no indicado'}. Atención: ${hours}. Acceso: ${access}.`;
    });
    const next = account.nextCharge
      ? `${account.nextCharge.amount.toFixed(2)} € el ${account.nextCharge.date}`
      : 'ninguno previsto';
    return [
      'Sus locales:',
      ...lines,
      `Próximo cargo: ${next}.`,
      `Estado de su acceso: ${cut ? 'cortado por un pago pendiente' : 'activo'}.`,
    ].join('\n');
  }

  /** Puertas que el inquilino puede abrir desde el portal («tu móvil es la llave»). */
  @Public()
  @Get('me/doors')
  async myDoors(@Headers('authorization') auth: string | undefined): Promise<PortalDoorDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth, { whileHeld: true });
    return this.accessVerify.listDoorsForCustomer(tenantId, customerId);
  }

  /** El inquilino abre una puerta desde el portal. */
  @Public()
  @ThrottlePortalAction()
  @Post('me/doors/:deviceId/open')
  async openDoor(
    @Headers('authorization') auth: string | undefined,
    @Param('deviceId', new ParseUUIDPipe()) deviceId: string,
    @Req() req: Request,
  ): Promise<PortalOpenDoorResultDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth, { whileHeld: true });
    return this.accessVerify.openForCustomer({
      tenantId,
      customerId,
      deviceId,
      ...(req.ip ? { ipAddress: req.ip } : {}),
    });
  }

  /** Chat con el staff: hilo del inquilino. */
  @Public()
  @Get('me/messages')
  async myMessages(
    @Headers('authorization') auth: string | undefined,
    @Query('before', new ParseUUIDPipe({ optional: true })) before?: string,
  ): Promise<CustomerMessageDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.messages.list(tenantId, customerId, 'customer', undefined, before);
  }

  /** Avisos en vivo del inquilino: solo que hay algo nuevo en su conversación. */
  @Public()
  @Get('me/stream')
  async myStream(
    @Headers('authorization') auth: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const { customerId } = await this.requirePortalSession(auth);
    await this.realtime.stream(res, [realtimeChannels.customer(customerId)]);
  }

  /** Nº de mensajes del staff sin leer — para el badge de la pestaña «Mensajes». */
  @Public()
  @Get('me/messages/unread-count')
  async myMessagesUnread(
    @Headers('authorization') auth: string | undefined,
  ): Promise<{ count: number }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return { count: await this.messages.countUnreadForCustomer(tenantId, customerId) };
  }

  /** Horario en el que el equipo contesta. */
  @Public()
  @Get('me/messages/hours')
  async messageHours(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalMessageHoursDto> {
    const { tenantId } = await this.requirePortalSession(auth);
    return this.messages.portalHours(tenantId);
  }

  /** El inquilino envía un mensaje al staff. */
  @Public()
  @ThrottleChat()
  @Post('me/messages')
  async sendMessage(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalSendMessageDto,
  ): Promise<CustomerMessageDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.messages.sendFromCustomer(
      tenantId,
      customerId,
      body.body,
      'portal',
      true,
      messageAttachmentsOf(body),
    );
  }

  /** URL firmada para adjuntar una imagen o PDF al mensaje. */
  @Public()
  @ThrottleChat()
  @Post('me/messages/upload-url')
  @HttpCode(HttpStatus.OK)
  async messageUploadUrl(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalMessageAttachmentUploadDto,
  ): Promise<MessageAttachmentUploadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.messages.requestAttachmentUpload(tenantId, customerId, body.mimeType);
  }

  /** Accesorios a la venta (catálogo del negocio con stock). */
  @Public()
  @Get('me/products')
  async myProducts(@Headers('authorization') auth: string | undefined): Promise<ProductDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listProducts(tenantId, customerId);
  }

  /** El inquilino compra accesorios → venta + factura emitida (pagable en el portal). */
  @Public()
  @ThrottleLogin()
  @Post('me/purchases')
  async purchase(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalPurchaseDto,
  ): Promise<ProductSaleDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.purchaseProducts(tenantId, customerId, body.items);
  }

  /** Planes de seguro/protección que ofrece el negocio. */
  @Public()
  @Get('me/insurance-plans')
  async myInsurancePlans(
    @Headers('authorization') auth: string | undefined,
  ): Promise<InsurancePlanDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listInsurancePlans(tenantId, customerId);
  }

  /** El inquilino contrata (planId) o quita (null) el seguro en uno de sus contratos. */
  @Public()
  @ThrottleLogin()
  @Put('me/contracts/:id/insurance')
  async setMyContractInsurance(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: PortalSetInsuranceDto,
  ): Promise<PortalContractDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.setMyContractInsurance(tenantId, customerId, id, body.planId);
  }

  /** Preferencias de comunicación: ofertas y avisos por WhatsApp. */
  @Public()
  @Get('me/preferences')
  async myPreferences(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalPreferencesDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.getPreferences(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Patch('me/preferences')
  async updateMyPreferences(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalPreferencesBodyDto,
  ): Promise<PortalPreferencesDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.updatePreferences(tenantId, customerId, input);
  }

  /** Datos de perfil del inquilino (contacto + facturación). */
  @Public()
  @Get('me/profile')
  async myProfile(@Headers('authorization') auth: string | undefined): Promise<PortalProfileDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.getMyProfile(tenantId, customerId);
  }

  /** El inquilino edita sus datos de contacto y facturación (no el email). */
  @Public()
  @ThrottleLogin()
  @Patch('me/profile')
  async updateMyProfile(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalUpdateProfileDto,
  ): Promise<PortalProfileDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.updateMyProfile(tenantId, customerId, body);
  }

  /** Historial de cobros (transacciones de pago) del inquilino. */
  @Public()
  @Get('me/payments')
  async myPayments(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalPaymentDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listMyPayments(tenantId, customerId);
  }

  /** Locales del inquilino (dirección, horario de acceso, contacto). */
  @Public()
  @Get('me/facilities')
  async myFacilities(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalFacilityDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listMyFacilities(tenantId, customerId);
  }

  // ----------------------- acceso por QR/PIN -------------------------------

  @Public()
  @Get('me/access')
  async myAccess(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalAccessCredentialDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth, { whileHeld: true });
    return this.access.listForPortal(tenantId, customerId);
  }

  // ----------------------- contratos / move-out ----------------------------

  @Public()
  @Get('me/contracts')
  async myContracts(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalContractDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contracts.listForCustomer(tenantId, customerId);
  }

  /** Contratos ya terminados, con su documento y la fianza. */
  @Public()
  @Get('me/contracts/past')
  async myPastContracts(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalPastContractDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contracts.listPastForCustomer(tenantId, customerId);
  }

  /** Contratos que esperan su firma (enlace enviado o reserva online sin firmar). */
  @Public()
  @Get('me/contracts/pending-signature')
  async myPendingSignatures(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalPendingSignatureDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.signatures.pendingForCustomer(tenantId, customerId);
  }

  /** Enlace de firma nuevo para uno de esos contratos (el del correo deja de valer). */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/sign-link')
  @HttpCode(HttpStatus.OK)
  async mySignLink(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalSignLinkDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.signatures.signLinkForCustomer(tenantId, customerId, id);
  }

  /** Anula una reserva suya sin pagar y libera el trastero. */
  @Public()
  @ThrottlePortalAction()
  @Delete('me/contracts/:id/booking')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancelMyBooking(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.signatures.cancelOwnBooking(tenantId, customerId, id);
  }

  /** Anexos de sus contratos (pendientes de firmar y firmados). */
  @Public()
  @Get('me/annexes')
  async myAnnexes(@Headers('authorization') auth: string | undefined): Promise<PortalAnnexDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.annexes.listForCustomer(tenantId, customerId);
  }

  /** Enlace nuevo para firmar un anexo pendiente. */
  @Public()
  @ThrottleLogin()
  @Post('me/annexes/:id/sign-link')
  @HttpCode(HttpStatus.OK)
  async myAnnexSignLink(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalSignLinkDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.annexes.signLinkForCustomer(tenantId, customerId, id);
  }

  /** URL temporal para descargar el PDF de un anexo firmado. */
  @Public()
  @Get('me/annexes/:id/pdf')
  async myAnnexPdf(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ url: string }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.annexes.pdfForCustomer(tenantId, customerId, id);
  }

  /** URL temporal para descargar el PDF del contrato firmado. */
  @Public()
  @Get('me/contracts/:id/signed-pdf')
  async myContractPdf(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalDownloadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.getMyContractPdf(tenantId, customerId, id);
  }

  /** El texto del contrato firmado (para leerlo aunque aún no haya PDF). */
  @Public()
  @Get('me/contracts/:id/terms')
  async myContractTerms(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalContractTermsDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.getMyContractTerms(tenantId, customerId, id);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/request-move-out')
  @HttpCode(HttpStatus.OK)
  async requestMoveOut(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: RequestMoveOutDto,
  ): Promise<PortalContractDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contracts.requestEndByCustomer({
      tenantId,
      customerId,
      contractId: id,
      endDate: input.endDate,
    });
  }

  /** Lo que se le devolvería al cancelar su reserva antes de la apertura. */
  @Public()
  @Get('me/contracts/:id/pre-opening-cancel')
  async preOpeningCancelPreview(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PreOpeningCancelPreviewDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.preOpening.cancelPreview(tenantId, id, { customerId });
  }

  /** El inquilino cancela su reserva antes de que abra el local. */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/pre-opening-cancel')
  @HttpCode(HttpStatus.OK)
  async preOpeningCancel(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<{ cancelled: true }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.preOpening.cancel({
      tenantId,
      userId: null,
      contractId: id,
      customerId,
      reason: 'Cancelada por el inquilino desde su área de clientes',
      meta: {
        ...(req.header('user-agent') ? { userAgent: req.header('user-agent')! } : {}),
        ...(req.ip ? { ipAddress: req.ip } : {}),
      },
    });
    return { cancelled: true };
  }

  /** Lo que se le devolvería si desiste hoy de un contrato firmado a distancia. */
  @Public()
  @Get('me/contracts/:id/withdrawal')
  async withdrawalPreview(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ContractWithdrawalDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.withdrawal.preview(tenantId, id, { customerId });
  }

  /** El inquilino desiste del contrato en los 14 días siguientes a la firma. */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/withdraw')
  @HttpCode(HttpStatus.OK)
  async withdraw(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<{ withdrawn: true }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.withdrawal.withdraw({
      tenantId,
      userId: null,
      contractId: id,
      customerId,
      input: { note: 'Desde su área de clientes' },
      meta: {
        ...(req.header('user-agent') ? { userAgent: req.header('user-agent')! } : {}),
        ...(req.ip ? { ipAddress: req.ip } : {}),
      },
    });
    return { withdrawn: true };
  }

  /** Cambia la fecha de una baja ya pedida. */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/move-out-date')
  @HttpCode(HttpStatus.OK)
  async changeMoveOutDate(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: RequestMoveOutDto,
  ): Promise<PortalContractDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const updated = await this.contracts.changeMoveOutDateByCustomer({
      tenantId,
      customerId,
      contractId: id,
      endDate: input.endDate,
    });
    await this.notifications
      .create(tenantId, {
        type: 'contract.move_out_date_changed',
        title: `Nueva fecha de baja — ${updated.unitCode}`,
        body: `El inquilino cambia la salida al ${(updated.endDate ?? input.endDate).split('-').reverse().join('/')}.`,
        link: `/contracts/${id}`,
        contractId: id,
      })
      .catch(() => undefined);
    return updated;
  }

  /** El inquilino cancela una baja en curso → el contrato vuelve a `active`. */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/cancel-move-out')
  @HttpCode(HttpStatus.OK)
  async cancelMoveOut(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalContractDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contracts.cancelMoveOutByCustomer({ tenantId, customerId, contractId: id });
  }

  @Public()
  @Get('me/retention-offers')
  async retentionOffers(@Headers('authorization') auth: string | undefined) {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.retention.listForCustomer(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/retention-offers/:id/accept')
  @HttpCode(HttpStatus.OK)
  async acceptRetentionOffer(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.retention.acceptByCustomer({ tenantId, customerId, offerId: id });
  }

  @Public()
  @ThrottleLogin()
  @Post('me/retention-offers/:id/decline')
  @HttpCode(HttpStatus.OK)
  async declineRetentionOffer(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.retention.declineByCustomer({ tenantId, customerId, offerId: id });
  }

  // ----------------------- accesos (historial) -----------------------------

  /** Historial de accesos del inquilino (sus entradas) — transparencia/seguridad. */
  @Public()
  @Get('me/access-logs')
  async myAccessLogs(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalAccessLogDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.access.listLogsForCustomer(tenantId, customerId);
  }

  // ----------------------- documentos --------------------------------------

  /** Documentos del inquilino (KYC): el inquilino los ve y sube los suyos. */
  @Public()
  @Get('me/documents')
  async myDocuments(
    @Headers('authorization') auth: string | undefined,
  ): Promise<CustomerDocumentDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.documents.list(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/documents/upload-url')
  async myDocumentUploadUrl(
    @Headers('authorization') auth: string | undefined,
    @Body() input: RequestDocumentUploadDto,
  ): Promise<CustomerDocumentUploadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.documents.requestUploadUrl(tenantId, customerId, input);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/documents')
  async registerMyDocument(
    @Headers('authorization') auth: string | undefined,
    @Body() input: RegisterDocumentDto,
  ): Promise<CustomerDocumentDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    // El inquilino sube su propio documento → sin usuario staff (`userId: null`).
    return this.documents.register({
      tenantId,
      userId: null,
      customerId,
      input,
      meta: { ipAddress: undefined, userAgent: undefined },
    });
  }

  /** Documentos que el equipo le ha pedido y aún no ha subido. */
  @Public()
  @Get('me/document-requests')
  async myDocumentRequests(@Headers('authorization') auth: string | undefined) {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.documents.pendingRequests(tenantId, customerId);
  }

  /** Borra un documento que subió él mismo. */
  @Public()
  @ThrottleLogin()
  @Delete('me/documents/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteMyDocument(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.documents.deleteOwn(tenantId, customerId, id);
  }

  /** URL temporal para descargar uno de sus documentos (bucket privado). */
  @Public()
  @Get('me/documents/:id/download')
  async downloadMyDocument(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalDownloadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.documents.getDownloadUrl(tenantId, customerId, id);
  }

  // ----------------------- incidencias -------------------------------------

  @Public()
  @Get('me/incidents')
  async myIncidents(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalIncidentDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.incidents.listForCustomer(tenantId, customerId);
  }

  /** Problemas generales avisados en sus locales. */
  @Public()
  @Get('me/incidents/notices')
  async facilityNotices(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalFacilityNoticeDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.incidents.facilityNotices(tenantId, customerId);
  }

  @Public()
  @ThrottlePortalAction()
  @Post('me/incidents/:id/comments')
  async replyIncident(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: PortalIncidentReplyDto,
  ): Promise<PortalIncidentDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.incidents.replyFromPortal({ tenantId, customerId, id, input });
  }

  @Public()
  @ThrottlePortalAction()
  @Post('me/incidents/:id/reopen')
  @HttpCode(HttpStatus.OK)
  async reopenIncident(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: PortalIncidentReplyDto,
  ): Promise<PortalIncidentDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.incidents.reopenFromPortal({ tenantId, customerId, id, input });
  }

  /** «No puedo entrar»: avisa al equipo como urgente. */
  @Public()
  @ThrottlePortalAction()
  @Post('me/access-help')
  async accessHelp(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalAccessHelpDto,
  ): Promise<PortalIncidentDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const doors = input.deviceId
      ? await this.accessVerify.listDoorsForCustomer(tenantId, customerId)
      : [];
    const door = doors.find((d) => d.id === input.deviceId);
    return this.incidents.accessHelp({
      tenantId,
      customerId,
      problem: input.problem,
      note: input.note,
      ...(door ? { door: { name: door.name, facilityId: door.facilityId } } : {}),
    });
  }

  /** Subida de una foto para la incidencia que va a reportar (hasta 4). */
  @Public()
  @ThrottlePortalAction()
  @Post('me/incidents/photo-upload-url')
  @HttpCode(HttpStatus.OK)
  async incidentPhotoUploadUrl(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalOpsFileUploadDto,
  ): Promise<MessageAttachmentUploadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.incidents.portalPhotoUploadUrl(tenantId, customerId, input.mimeType);
  }

  @Public()
  @ThrottlePortalAction()
  @Post('me/incidents')
  async reportIncident(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalReportIncidentDto,
  ): Promise<PortalIncidentDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.incidents.createFromPortal({ tenantId, customerId, input });
  }

  // ----------------------- notificaciones push -----------------------------

  @Public()
  @Get('me/push/public-key')
  async pushPublicKey(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PushPublicKeyDto> {
    await this.requirePortalSession(auth);
    return { publicKey: this.push.getPublicKey() };
  }

  @Public()
  @ThrottleLogin()
  @Post('me/push/subscribe')
  @HttpCode(HttpStatus.NO_CONTENT)
  async pushSubscribe(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PushSubscribeDto,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.push.subscribe(tenantId, customerId, input);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/push/unsubscribe')
  @HttpCode(HttpStatus.NO_CONTENT)
  async pushUnsubscribe(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PushUnsubscribeDto,
  ): Promise<void> {
    const { tenantId, customerId } = await this.requirePortalSession(auth);
    await this.push.unsubscribe(tenantId, customerId, input.endpoint);
  }

  // ----------------------- cambio de trastero ------------------------------

  @Public()
  @Get('me/unit-change-requests')
  async myUnitChangeRequests(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalUnitChangeRequestDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.unitChanges.listForCustomer(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/unit-change-requests')
  async requestUnitChange(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalUnitChangeRequestDto2,
  ): Promise<PortalUnitChangeRequestDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.unitChanges.createFromPortal({ tenantId, customerId, input });
  }

  @Public()
  @ThrottlePortalAction()
  @Delete('me/unit-change-requests/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancelUnitChange(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.unitChanges.cancelFromPortal(tenantId, customerId, id);
  }

  /** Acepta o rechaza la cuota que le propone el equipo para el cambio. */
  @Public()
  @ThrottlePortalAction()
  @Post('me/unit-change-requests/:id/respond')
  @HttpCode(HttpStatus.OK)
  async respondUnitChange(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: RespondUnitChangeDto,
  ): Promise<PortalUnitChangeRequestDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.unitChanges.respondFromPortal(tenantId, customerId, id, input.accept);
  }

  /** Plano de la planta de un trastero libre, para verlo antes de pedirlo. */
  @Public()
  @Get('me/units/:unitId/plan')
  async unitPlan(
    @Headers('authorization') auth: string | undefined,
    @Param('unitId', new ParseUUIDPipe()) unitId: string,
  ): Promise<{ plan: PortalFacilityPlanDto | null }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const units = await this.unitRequests.availableForCustomer(tenantId, customerId);
    if (!units.some((u) => u.id === unitId)) {
      throw new NotFoundException({ code: 'unit_not_found', message: 'Trastero no encontrado' });
    }
    return { plan: await this.portal.unitPlan(tenantId, unitId) };
  }

  /** Copia de sus datos (acceso y portabilidad, RGPD). */
  @Public()
  @ThrottleRegister()
  @Get('me/data')
  async myData(
    @Headers('authorization') auth: string | undefined,
  ): Promise<Record<string, unknown>> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.exportMyData(tenantId, customerId);
  }

  // ------------------ contratar trastero adicional -------------------------

  /** Trasteros disponibles en los locales del inquilino. */
  @Public()
  @Get('me/available-units')
  async myAvailableUnits(
    @Headers('authorization') auth: string | undefined,
  ): Promise<AvailableUnitDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.unitRequests.availableForCustomer(tenantId, customerId);
  }

  @Public()
  @Get('me/unit-requests')
  async myUnitRequests(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalUnitRequestDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.unitRequests.listForCustomer(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/unit-requests')
  async requestAdditionalUnit(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalUnitRequestDto2,
  ): Promise<PortalUnitRequestDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.unitRequests.createFromPortal({ tenantId, customerId, input });
  }

  /** Lista de espera: tipos agotados de sus locales + sus altas vigentes. */
  @Public()
  @Get('me/waitlist')
  async myWaitlist(@Headers('authorization') auth: string | undefined): Promise<PortalWaitlistDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.waitlist.portalView(tenantId, customerId);
  }

  /** El inquilino se apunta a la cola de un (local, tipo) agotado de sus locales. */
  @Public()
  @ThrottleLogin()
  @Post('me/waitlist')
  async joinWaitlist(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalJoinWaitlistDto,
  ): Promise<PortalWaitlistDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.waitlist.joinFromPortal(tenantId, customerId, input);
  }

  /** El inquilino sale de la cola. */
  @Public()
  @ThrottleLogin()
  @Delete('me/waitlist/:id')
  async leaveWaitlist(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalWaitlistDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.waitlist.cancelFromPortal(tenantId, customerId, id);
  }

  /** Self-service: contrata un trastero disponible (crea contrato + 1ª factura). */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts')
  async bookUnit(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalBookUnitDto2,
    @Req() req: Request,
  ): Promise<PortalBookUnitResultDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.signatures.bookForExistingCustomer({
      tenantId,
      customerId,
      unitId: input.unitId,
      months: input.months,
      couponCode: input.couponCode || undefined,
      startDate: input.startDate || undefined,
      meta: { ipAddress: req.ip, userAgent: req.header('user-agent') },
    });
  }

  /** Resumen del pago al contratar un trastero (meses, cupón, IVA y fianza). */
  @Public()
  @ThrottlePortalAction()
  @Post('me/units/:unitId/quote')
  @HttpCode(HttpStatus.OK)
  async quoteUnit(
    @Headers('authorization') auth: string | undefined,
    @Param('unitId', new ParseUUIDPipe()) unitId: string,
    @Body() input: PortalUnitQuoteDto,
  ): Promise<FirstPaymentQuoteDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.signatures.quoteForExistingCustomer({
      tenantId,
      customerId,
      unitId,
      months: input.months,
      couponCode: input.couponCode || undefined,
      startDate: input.startDate || undefined,
    });
  }

  // ----------------------- referidos ---------------------------------------

  @Public()
  @Get('me/referrals')
  async myReferrals(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalReferralDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.referrals.getPortalView(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/access/:id/regenerate')
  @HttpCode(HttpStatus.OK)
  async regenerateAccess(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PortalAccessCredentialDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.access.regenerateForCustomer(tenantId, customerId, id);
  }

  /** Quita un acceso adicional o anula un pase de visita propio. */
  @Public()
  @ThrottleLogin()
  @Delete('me/access/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeAccess(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.access.removeForCustomer(tenantId, customerId, id);
  }

  /** Personas a las que el inquilino autoriza (entrar, recoger, gestionar). */
  @Public()
  @Get('me/authorized-persons')
  async myAuthorizedPersons(
    @Headers('authorization') auth: string | undefined,
  ): Promise<CustomerAuthorizedPersonDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.authorized.list(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/authorized-persons')
  async addAuthorizedPerson(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalAuthorizedPersonDto,
  ): Promise<CustomerAuthorizedPersonDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.authorized.create({ tenantId, userId: null, customerId, input });
  }

  @Public()
  @ThrottleLogin()
  @Delete('me/authorized-persons/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeAuthorizedPerson(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    await this.authorized.remove({ tenantId, userId: null, customerId, id });
  }

  /** Pase de visita de un solo uso para hoy (mudanza, un familiar…). */
  @Public()
  @ThrottleLogin()
  @Post('me/access/visitor')
  async createVisitorPass(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalVisitorPassDto,
  ): Promise<PortalAccessCredentialDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    let name = input.name?.trim() ?? '';
    if (input.authorizedPersonId) {
      const person = (await this.authorized.list(tenantId, customerId)).find(
        (p) => p.id === input.authorizedPersonId,
      );
      if (!person) {
        throw new BadRequestException({
          code: 'authorized_person_not_found',
          message: 'Esa persona no está entre tus autorizados',
        });
      }
      name = person.fullName;
    }
    const pass = await this.access.createVisitorPassForCustomer(tenantId, customerId, {
      label: name,
      facilityId: input.facilityId,
      authorizedPersonId: input.authorizedPersonId ?? null,
      date: input.date,
      from: input.from,
      to: input.to,
    });
    // El equipo sabe quién va a venir.
    const when = input.date ? `el ${input.date.split('-').reverse().join('/')}` : 'hoy';
    await this.notifications
      .create(tenantId, {
        type: 'access.visitor_pass_created',
        title: `Pase de visita para ${when}: ${name}`,
        body: `Creado por el inquilino desde su área de clientes. Vale una visita${
          input.from || input.to ? ` de ${input.from ?? '00:00'} a ${input.to ?? '24:00'}` : ''
        }.`,
        link: `/customers/${customerId}`,
        facilityId: pass.facilityId,
      })
      .catch(() => undefined);
    const { facilityId: _f, ...dto } = pass;
    return dto;
  }

  /** El inquilino se crea un acceso adicional (familiar, etc.) hasta el límite. */
  @Public()
  @ThrottleLogin()
  @Post('me/access/extra')
  async createExtraAccess(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalCreateExtraAccessDto,
  ): Promise<PortalAccessCredentialDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.access.createExtraForCustomer(tenantId, customerId, input);
  }

  /** Disponibilidad + precio del pase nocturno (para la card del portal). */
  @Public()
  @Get('me/access/night-pass')
  async nightPassInfo(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalNightPassInfoDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.nightPass.info(tenantId, customerId);
  }

  /** El inquilino compra un pase nocturno (código de un solo uso, se factura). */
  @Public()
  @ThrottleLogin()
  @Post('me/access/night-pass')
  async buyNightPass(
    @Headers('authorization') auth: string | undefined,
    @Body() body: unknown,
  ): Promise<PortalAccessCredentialDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    // Body opcional (compras previas sin local): se valida a mano para aceptar vacío.
    const parsed = PortalBuyNightPassSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'validation_failed', message: 'Local no válido' });
    }
    return this.nightPass.buy(tenantId, customerId, parsed.data.facilityId);
  }

  /** Historial de pases nocturnos comprados por el inquilino. */
  @Public()
  @Get('me/access/night-passes')
  async nightPassHistory(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalNightPassDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.nightPass.history(tenantId, customerId);
  }

  @Public()
  @Get('me/payment-methods')
  async myPaymentMethods(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PaymentMethodDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.listMyPaymentMethods(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/payment-methods/setup-intent')
  @HttpCode(HttpStatus.OK)
  async mySetupIntent(
    @Headers('authorization') auth: string | undefined,
  ): Promise<SetupIntentResponseDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.createMySetupIntent(tenantId, customerId);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/payment-methods')
  async registerMyPaymentMethod(
    @Headers('authorization') auth: string | undefined,
    @Body() input: PortalRegisterPaymentMethodDto,
  ): Promise<PaymentMethodDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.registerMyPaymentMethod(tenantId, customerId, input);
  }

  /** ¿Se puede pagar con tarjeta/IBAN por Stripe? (si no, se ocultan sus formularios). */
  @Public()
  @Get('me/payments/options')
  async paymentOptions(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalPaymentOptionsDto> {
    const { tenantId } = await this.requirePortalSession(auth);
    const [cardPayments, offline, demoCard] = await Promise.all([
      this.portal.cardPaymentsAvailable(tenantId),
      this.offline.options(tenantId),
      this.demoCard.isDemo(tenantId),
    ]);
    return { cardPayments, ...offline, demoCard };
  }

  /** ¿Ofrece el negocio pago con tarjeta/Bizum vía Redsys? (para gatear los botones). */
  @Public()
  @Get('me/redsys/enabled')
  async redsysEnabled(@Headers('authorization') auth: string | undefined): Promise<{
    enabled: boolean;
    bizumEnabled: boolean;
    cardEnabled: boolean;
    cardOnFileEnabled: boolean;
  }> {
    const { tenantId } = await this.requirePortalSession(auth);
    return this.redsys.availability(tenantId);
  }

  @Public()
  @Get('me/gocardless/enabled')
  async goCardlessEnabled(
    @Headers('authorization') auth: string | undefined,
  ): Promise<{ enabled: boolean }> {
    const { tenantId } = await this.requirePortalSession(auth);
    return { enabled: await this.portal.isGoCardlessEnabled(tenantId) };
  }

  @Public()
  @ThrottleLogin()
  @Post('me/gocardless/mandate/start')
  @HttpCode(HttpStatus.OK)
  async startMyGoCardlessMandate(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalGoCardlessMandateStartDto,
  ): Promise<GoCardlessMandateStartDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.startMyGoCardlessMandate(tenantId, customerId, body.returnOrigin);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/gocardless/mandate/complete')
  @HttpCode(HttpStatus.OK)
  async completeMyGoCardlessMandate(
    @Headers('authorization') auth: string | undefined,
    @Body() body: PortalGoCardlessMandateCompleteDto,
  ): Promise<PaymentMethodDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.completeMyGoCardlessMandate(tenantId, customerId, body.billingRequestId);
  }

  @Public()
  @ThrottlePayment()
  @Post('me/invoices/:id/charge')
  @HttpCode(HttpStatus.OK)
  async chargeMyInvoice(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) invoiceId: string,
    @Body() body: unknown,
  ): Promise<PortalChargeResultDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    // El cuerpo es opcional (sin él se paga todo lo pendiente).
    const parsed = PortalChargeInvoiceSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_body', message: 'Petición no válida' });
    }
    // La fianza suelta de una factura pendiente se cobra con ella (un solo pago).
    const target = parsed.data.installment
      ? invoiceId
      : await this.portal.paymentHead(tenantId, customerId, invoiceId);
    await this.generalTerms.assertAcceptedForInvoices(tenantId, customerId, [target]);
    return this.portal.chargeMyInvoice(tenantId, customerId, target, {
      ...(parsed.data.installment ? { installment: true } : {}),
    });
  }

  /** Tras confirmar con su banco un cobro que lo pedía: cómo ha quedado. */
  @Public()
  @ThrottlePayment()
  @Post('me/payments/:id/sync')
  @HttpCode(HttpStatus.OK)
  async syncPayment(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) paymentId: string,
  ): Promise<{ status: string; purchase?: BrowserPurchaseDto | null }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.portal.syncMyPayment(tenantId, customerId, paymentId);
  }

  /** Acepta las condiciones generales de un contrato antes de su primer pago. */
  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/general-terms')
  @HttpCode(HttpStatus.OK)
  async acceptGeneralTerms(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) contractId: string,
    @Body() body: AcceptGeneralTermsBody,
    @Req() req: Request,
  ): Promise<GeneralTermsToAcceptDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    // Solo sus contratos (el de otro inquilino da 404) y solo si las pide.
    if (await this.generalTerms.contractNeedsAcceptance(tenantId, customerId, contractId)) {
      await this.generalTerms.acceptOnce({
        tenantId,
        customerId,
        contractId,
        hash: body.generalTermsHash,
        channel: 'remote',
        ipAddress: req.ip ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      });
    }
    return this.generalTerms.toAccept(tenantId, contractId);
  }

  /** Pagará por transferencia (IBAN por correo), en el local o por domiciliación. */
  @Public()
  @ThrottleLogin()
  @Post('me/invoices/:id/offline-payment')
  @HttpCode(HttpStatus.OK)
  async chooseOfflinePayment(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) invoiceId: string,
    @Body() input: PortalOfflinePaymentDto,
  ): Promise<PortalOfflinePaymentResultDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const target = await this.portal.paymentHead(tenantId, customerId, invoiceId);
    await this.generalTerms.assertAcceptedForInvoices(tenantId, customerId, [target]);
    return this.offline.choose(tenantId, customerId, target, input);
  }

  /**
   * Cuenta de demostración: pago con tarjeta SIMULADO. No llama a ninguna
   * pasarela; apunta el cobro dentro de la demo. 403 en cualquier otro negocio.
   */
  @Public()
  @ThrottleLogin()
  @Post('me/invoices/:id/demo-card-payment')
  @HttpCode(HttpStatus.OK)
  async demoCardPayment(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) invoiceId: string,
  ): Promise<PortalDemoCardPaymentResultDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    const target = await this.portal.paymentHead(tenantId, customerId, invoiceId);
    await this.generalTerms.assertAcceptedForInvoices(tenantId, customerId, [target]);
    return this.demoCard.pay(tenantId, customerId, target);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/invoices/:id/redsys-redirect')
  @HttpCode(HttpStatus.OK)
  async redsysRedirect(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) invoiceId: string,
    @Body() body: RedsysRedirectBody,
  ): Promise<RedsysRedirectDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    if (!body.installment) {
      invoiceId = await this.portal.paymentHead(tenantId, customerId, invoiceId);
    }
    await this.generalTerms.assertAcceptedForInvoices(tenantId, customerId, [
      invoiceId,
      ...(body.extraInvoiceIds ?? []),
    ]);
    if (body.installment && body.extraInvoiceIds?.length) {
      throw new BadRequestException({
        code: 'installment_alone',
        message: 'La cuota de un plan se paga sola, sin otras facturas',
      });
    }
    const installmentCents = body.installment
      ? await this.portal.installmentCents(tenantId, customerId, invoiceId)
      : null;
    return this.redsys.createRedirect(tenantId, invoiceId, {
      expectedCustomerId: customerId,
      ...(body.payMethod ? { payMethod: body.payMethod } : {}),
      ...(body.saveCard ? { saveCard: true } : {}),
      ...(body.extraInvoiceIds?.length ? { extraInvoiceIds: body.extraInvoiceIds } : {}),
      ...(installmentCents ? { amountCents: installmentCents } : {}),
      ...(body.returnOrigin ? { returnOrigin: body.returnOrigin } : {}),
      ...(body.locale ? { locale: body.locale } : {}),
    });
  }

  // ----------------------- ficha del contrato y pagos -----------------------

  @Public()
  @Get('me/contracts/:id/detail')
  async contractDetail(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PortalContractDetailDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contractTools.detail(tenantId, customerId, id);
  }

  @Public()
  @ThrottleLogin()
  @Post('me/contracts/:id/renewal-request')
  @HttpCode(HttpStatus.OK)
  async requestRenewal(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: PortalRenewalRequestDto,
  ): Promise<PortalContractDetailDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contractTools.requestRenewal(tenantId, customerId, id, input.months);
  }

  @Public()
  @Get('me/contracts/:id/move-out-preview')
  async moveOutPreview(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('endDate') endDate: string,
  ): Promise<PortalMoveOutPreviewDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contractTools.moveOutPreview(tenantId, customerId, id, endDate ?? '');
  }

  @Public()
  @Get('me/advance-options')
  async advanceOptions(
    @Headers('authorization') auth: string | undefined,
  ): Promise<PortalAdvanceOptionDto[]> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contractTools.advanceOptions(tenantId, customerId);
  }

  @Public()
  @ThrottlePayment()
  @Post('me/contracts/:id/advance')
  @HttpCode(HttpStatus.OK)
  async createAdvance(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: PortalAdvanceDto,
  ): Promise<{ invoiceId: string; total: number }> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contractTools.createAdvance(tenantId, customerId, id, input.months);
  }

  /** Recibo en PDF de un cobro. */
  @Public()
  @ThrottleLogin()
  @Get('me/payments/:id/receipt')
  async paymentReceipt(
    @Headers('authorization') auth: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<PortalDownloadDto> {
    const { customerId, tenantId } = await this.requirePortalSession(auth);
    return this.contractTools.receipt(tenantId, customerId, id);
  }

  /**
   * Auth manual del portal: el JWT corto (purpose 'portal') viaja como
   * Bearer. No hay guard dedicado porque el resto del API usa JwtAuthGuard
   * de staff y estos endpoints son @Public por diseño.
   */
  private async requirePortalSession(
    auth: string | undefined,
    opts: { whileHeld?: boolean } = {},
  ): Promise<{ customerId: string; tenantId: string; authTime: number }> {
    if (!auth?.startsWith('Bearer ')) {
      throw new UnauthorizedException({
        code: 'portal_token_required',
        message: 'Token requerido',
      });
    }
    return this.portal.verifyPortalToken(auth.slice('Bearer '.length), opts);
  }
}
