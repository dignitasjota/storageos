import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  AssignSubscriptionCouponSchema,
  CreateCheckoutSessionSchema,
  CreatePlatformSepaMandateSchema,
  SaasCancelRequestSchema,
  AddonRedsysRedirectSchema,
  CreatePortalSessionSchema,
  RedsysRedirectRequestSchema,
  SelfAssignAddonSchema,
  SelfChangePlanSchema,
  SelfPlanChangePreviewSchema,
  TenantBillingDetailsSchema,
  type SelfPlanChangePreviewDto,
  type BillingSessionResponseDto,
  type TenantBillingDetailsDto,
  type PlatformInvoiceDto,
  type PlatformSepaMandateDto,
  type PlatformSepaNextDebitDto,
  type PlatformSepaMandateTermsDto,
  type RedsysRedirectDto,
  type SelfAddonTrialResultDto,
  type SubscriptionCouponPreviewDto,
  type SubscriptionPlanDto,
  type TenantRedsysPaymentOptionsDto,
  type TenantSelfAddonsDto,
  type TenantSubscriptionDto,
  type TenantSubscriptionPaymentDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuditService } from '../auth/audit.service';

import { BillingSaasService } from './billing-saas.service';
import { PlatformDunningService } from './platform-dunning.service';
import { PlatformInvoicesService } from './platform-invoices.service';
import { PlatformRedsysService } from './platform-redsys/platform-redsys.service';
import { PlatformSepaMandateService } from './platform-sepa/platform-sepa-mandate.service';
import { PlatformSepaRemittanceService } from './platform-sepa/platform-sepa-remittance.service';
import { SaasAddonsService } from './saas-addons.service';
import { SaasCancelRequestService } from './saas-cancel-request.service';
import { SelfPlanChangeService } from './self-plan-change.service';
import { SubscriptionPlansService } from './subscription-plans.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Request, Response } from 'express';

class CreateCheckoutSessionDto extends createZodDto(CreateCheckoutSessionSchema) {}
class AssignSubscriptionCouponDto extends createZodDto(AssignSubscriptionCouponSchema) {}
class CreatePortalSessionDto extends createZodDto(CreatePortalSessionSchema) {}
class SelfAssignAddonDto extends createZodDto(SelfAssignAddonSchema) {}
class SelfChangePlanDto extends createZodDto(SelfChangePlanSchema) {}
class CreatePlatformSepaMandateDto extends createZodDto(CreatePlatformSepaMandateSchema) {}
class TenantBillingDetailsBody extends createZodDto(TenantBillingDetailsSchema) {}
class RedsysRedirectBody extends createZodDto(RedsysRedirectRequestSchema) {}
class AddonRedsysRedirectBody extends createZodDto(AddonRedsysRedirectSchema) {}

/** Código de cupón de la consulta (`?code=`): 400 si falta o es absurdo. */
function requireCouponCode(code: string | undefined): string {
  const trimmed = (code ?? '').trim();
  if (trimmed.length < 2 || trimmed.length > 60) {
    throw new BadRequestException({
      code: 'coupon_invalid',
      message: 'Escribe el código del cupón.',
    });
  }
  return trimmed;
}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

/**
 * Endpoints para que el OWNER del tenant gestione su suscripcion SaaS.
 *
 * Distinto de `/payments` (Fase 4, cobros a inquilinos) y de
 * `/settings/billing` (series de factura del tenant). Aqui solo se opera
 * con Stripe Checkout / Billing Portal de la propia suscripcion de la
 * plataforma.
 *
 * Solo `owner` puede gestionar la suscripcion porque implica responsabilidad
 * de pago hacia nosotros.
 */
@Controller('settings/saas-billing')
@RequirePermission('billing:configure')
export class BillingSaasController {
  constructor(
    private readonly service: BillingSaasService,
    private readonly addons_: SaasAddonsService,
    private readonly invoices: PlatformInvoicesService,
    private readonly sepaMandate: PlatformSepaMandateService,
    private readonly sepaRemittances: PlatformSepaRemittanceService,
    private readonly redsys: PlatformRedsysService,
    private readonly audit: AuditService,
    private readonly plans: SubscriptionPlansService,
    private readonly cancelRequests: SaasCancelRequestService,
    private readonly selfPlanChange: SelfPlanChangeService,
    private readonly dunning: PlatformDunningService,
  ) {}

  /** Planes que puede ver: los públicos, el suyo y los de sus propuestas. */
  @Get('plans')
  plansForTenant(@CurrentUser() user: AuthenticatedUser): Promise<SubscriptionPlanDto[]> {
    return this.plans.listForTenant(user.tenantId);
  }

  /** ¿Puede pagar la suscripción con tarjeta o Bizum (TPV de la plataforma)? */
  @Get('redsys')
  redsysOptions(@CurrentUser() user: AuthenticatedUser): Promise<TenantRedsysPaymentOptionsDto> {
    return this.redsys.paymentOptions(user.tenantId);
  }

  /** Formulario firmado para pagar un mes de la suscripción en el TPV. */
  @Post('redsys/redirect')
  @HttpCode(HttpStatus.OK)
  redsysRedirect(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: RedsysRedirectBody,
  ): Promise<RedsysRedirectDto> {
    return this.redsys.createRedirect(user.tenantId, {
      payMethod: body.payMethod,
      saveCard: body.saveCard,
      months: body.months,
    });
  }

  /** Deja de cobrar solo con la tarjeta guardada (vuelve al pago a mano). */
  @Delete('redsys/card')
  @HttpCode(HttpStatus.NO_CONTENT)
  async redsysDisableAutoCharge(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<void> {
    const meta = extractMeta(req);
    await this.redsys.disableAutoCharge(user.tenantId, {
      userId: user.sub,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /** Datos fiscales del tenant para sus facturas de suscripción (razón social, NIF, domicilio). */
  @Get('billing-details')
  getBillingDetails(@CurrentUser() user: AuthenticatedUser): Promise<TenantBillingDetailsDto> {
    return this.invoices.getTenantBillingDetails(user.tenantId);
  }

  @Post('billing-details')
  @HttpCode(HttpStatus.OK)
  updateBillingDetails(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: TenantBillingDetailsBody,
    @Req() req: Request,
  ): Promise<TenantBillingDetailsDto> {
    return this.invoices.updateTenantBillingDetails(user.tenantId, body, {
      userId: user.sub,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  @Get()
  async getCurrent(@CurrentUser() user: AuthenticatedUser): Promise<TenantSubscriptionDto> {
    return this.service.getCurrentSubscription(user.tenantId);
  }

  /**
   * Pide la baja (solo pago manual). No da de baja al instante: sigue activo
   * hasta el fin del periodo pagado, salvo que pague antes o la retire.
   * El body es opcional (`{}` o `{reason}`).
   */
  @Post('cancel-request')
  @HttpCode(HttpStatus.OK)
  async requestCancel(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: unknown,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    const parsed = SaasCancelRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'validation_error',
        message: 'El motivo no es válido (máximo 500 caracteres).',
      });
    }
    return this.cancelRequests.request(user.tenantId, user.sub, parsed.data, extractMeta(req));
  }

  /** Retira la petición de baja: el servicio sigue como antes. */
  @Delete('cancel-request')
  @HttpCode(HttpStatus.OK)
  async withdrawCancel(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    return this.cancelRequests.withdraw(user.tenantId, user.sub, extractMeta(req));
  }

  @Post('checkout')
  @HttpCode(HttpStatus.OK)
  async checkout(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: CreateCheckoutSessionDto,
    @Req() req: Request,
  ): Promise<BillingSessionResponseDto> {
    return this.service.createCheckoutSession({
      tenantId: user.tenantId,
      userId: user.sub,
      planId: input.planId,
      billingCycle: input.billingCycle,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
      couponCode: input.couponCode ?? null,
      meta: extractMeta(req),
    });
  }

  @Post('portal')
  @HttpCode(HttpStatus.OK)
  async portal(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: CreatePortalSessionDto,
    @Req() req: Request,
  ): Promise<BillingSessionResponseDto> {
    return this.service.createPortalSession({
      tenantId: user.tenantId,
      userId: user.sub,
      returnUrl: input.returnUrl,
      meta: extractMeta(req),
    });
  }

  /**
   * El tenant aplica un cupón a su suscripción, pague como pague: queda
   * asignado y descuenta sus próximas cuotas (antes solo valía en el Checkout
   * de Stripe y por SEPA o Redsys se ignoraba).
   */
  @Post('coupon')
  @HttpCode(HttpStatus.OK)
  async applyCoupon(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: AssignSubscriptionCouponDto,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    const result = await this.service.applyCouponToSubscription({
      tenantId: user.tenantId,
      code: input.code,
      source: 'self',
    });
    await this.audit.write({
      tenantId: user.tenantId,
      userId: user.sub,
      action: 'saas_billing.coupon_applied',
      entityType: 'TenantSubscription',
      entityId: result.id,
      changes: { code: result.coupon?.code ?? input.code },
      ipAddress: extractMeta(req).ipAddress ?? null,
      userAgent: extractMeta(req).userAgent ?? null,
    });
    return result;
  }

  /**
   * Lo que pagaría con un cupón antes de aplicarlo: su próxima cuota sin el
   * cupón y con él, cuántos meses y si sustituye al que tiene.
   */
  @Get('coupon/preview')
  couponPreview(
    @CurrentUser() user: AuthenticatedUser,
    @Query('code') code: string | undefined,
  ): Promise<SubscriptionCouponPreviewDto> {
    return this.service.couponPreview(user.tenantId, requireCouponCode(code));
  }

  /**
   * Vista previa del cambio de plan o de periodicidad: la cuota de hoy y la del
   * plan nuevo (el cálculo único), desde cuándo, qué se gana y qué se pierde, y
   * si algo lo impide (deuda, límites, anual con domiciliación o tarjeta).
   */
  @Get('change-plan/preview')
  previewChangePlan(
    @CurrentUser() user: AuthenticatedUser,
    @Query('planId') planId: string,
    @Query('billingCycle') billingCycle?: string,
  ): Promise<SelfPlanChangePreviewDto> {
    const parsed = SelfPlanChangePreviewSchema.safeParse({
      planId,
      ...(billingCycle ? { billingCycle } : {}),
    });
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_input',
        message: 'Plan o periodicidad no válidos',
      });
    }
    return this.selfPlanChange.preview(user.tenantId, parsed.data.planId, parsed.data.billingCycle);
  }

  /**
   * Anula la bajada de plan programada al final del periodo pagado (decisión
   * M6): se queda en el plan que tiene.
   */
  @Delete('change-plan/scheduled')
  @HttpCode(HttpStatus.OK)
  cancelScheduledPlanChange(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    return this.selfPlanChange.cancelScheduled({
      tenantId: user.tenantId,
      userId: user.sub,
      meta: extractMeta(req),
    });
  }

  /**
   * Cambio de plan (upgrade/downgrade) o de periodicidad. Con Stripe, sobre su
   * suscripción (prorrateo de Stripe); sin Stripe (a mano, domiciliación o
   * tarjeta guardada), subir es inmediato (precio nuevo desde la siguiente
   * cuota) y bajar queda programado al final del periodo pagado (decisión M6).
   */
  @Post('change-plan')
  @HttpCode(HttpStatus.OK)
  async changePlan(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: SelfChangePlanDto,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    return this.selfPlanChange.change({
      tenantId: user.tenantId,
      userId: user.sub,
      planId: input.planId,
      billingCycle: input.billingCycle,
      couponCode: input.couponCode ?? null,
      meta: extractMeta(req),
    });
  }

  // --- Add-ons self-service (el tenant contrata extras) ---

  @Get('addons')
  async addons(@CurrentUser() user: AuthenticatedUser): Promise<TenantSelfAddonsDto> {
    const [view, addonPayment] = await Promise.all([
      this.addons_.selfServiceView(user.tenantId),
      this.dunning.addonPaymentOptions(user.tenantId),
    ]);
    return { ...view, addonPayment };
  }

  /** Pagar lo que debe de un extra con tarjeta o Bizum (TPV de la plataforma). */
  @Post('addons/:assignmentId/redsys')
  @HttpCode(HttpStatus.OK)
  addonRedsysRedirect(
    @CurrentUser() user: AuthenticatedUser,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Body() body: AddonRedsysRedirectBody,
  ): Promise<RedsysRedirectDto> {
    return this.redsys.createAddonRedirect(user.tenantId, assignmentId, {
      payMethod: body.payMethod,
    });
  }

  /** Deja sin efecto la baja programada de un extra (sigue con él). */
  @Post('addons/:assignmentId/keep')
  @HttpCode(HttpStatus.OK)
  async keepAddon(
    @CurrentUser() user: AuthenticatedUser,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
    @Req() req: Request,
  ): Promise<TenantSelfAddonsDto> {
    const addonName = await this.addons_.assignmentName(user.tenantId, assignmentId);
    await this.addons_.keep(user.tenantId, assignmentId);
    const meta = extractMeta(req);
    await this.audit
      .write({
        tenantId: user.tenantId,
        userId: user.sub,
        action: 'saas_billing.addon_kept',
        entityType: 'TenantSubscriptionAddon',
        entityId: assignmentId,
        changes: { addonName },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      })
      .catch(() => undefined);
    return this.addons(user);
  }

  @Post('addons')
  @HttpCode(HttpStatus.OK)
  async contractAddon(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: SelfAssignAddonDto,
    @Req() req: Request,
  ): Promise<TenantSelfAddonsDto> {
    const view = await this.addons_.selfAssign(user.tenantId, body.addonId, body.quantity);
    // Constancia de quién contrató qué (como al cancelar o probar uno).
    const meta = extractMeta(req);
    const row = view.summary.addons.find((a) => a.addonId === body.addonId);
    await this.audit
      .write({
        tenantId: user.tenantId,
        userId: user.sub,
        action: 'saas_billing.addon_assigned',
        entityType: 'TenantSubscriptionAddon',
        entityId: row?.id ?? body.addonId,
        changes: { addonName: row?.name ?? null, quantity: body.quantity ?? 1 },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      })
      .catch(() => undefined);
    return view;
  }

  /**
   * Prueba gratis de un extra activada por el propio negocio (desde una
   * novedad de una función que su plan no incluye). Una por extra y negocio.
   */
  @Post('addons/:addonId/trial')
  @HttpCode(HttpStatus.OK)
  async startAddonTrial(
    @CurrentUser() user: AuthenticatedUser,
    @Param('addonId', new ParseUUIDPipe()) addonId: string,
    @Req() req: Request,
  ): Promise<SelfAddonTrialResultDto> {
    const result = await this.addons_.selfStartTrial(user.tenantId, addonId, user.sub);
    const meta = extractMeta(req);
    await this.audit
      .write({
        tenantId: user.tenantId,
        userId: user.sub,
        action: 'saas_billing.addon_trial_started',
        entityType: 'SubscriptionAddon',
        entityId: addonId,
        changes: { feature: result.feature, expiresAt: result.expiresAt },
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      })
      .catch(() => undefined);
    return result as SelfAddonTrialResultDto;
  }

  @Delete('addons/:assignmentId')
  async cancelAddon(
    @CurrentUser() user: AuthenticatedUser,
    @Param('assignmentId', new ParseUUIDPipe()) assignmentId: string,
  ): Promise<TenantSelfAddonsDto> {
    const addonName = await this.addons_.assignmentName(user.tenantId, assignmentId);
    const removed = await this.addons_.selfRemove(user.tenantId, assignmentId);
    // Baja al final del mes pagado: sigue en la lista con su fecha.
    const cancelAt = removed.summary.addons.find((a) => a.id === assignmentId)?.cancelAt ?? null;
    const view = {
      ...removed,
      addonPayment: await this.dunning.addonPaymentOptions(user.tenantId),
    };
    // Para la actividad del panel admin (quién cancela qué extra).
    await this.audit
      .write({
        tenantId: user.tenantId,
        userId: user.sub,
        action: 'saas_billing.addon_removed',
        entityType: 'TenantSubscriptionAddon',
        entityId: assignmentId,
        changes: { addonName, ...(cancelAt ? { cancelAt } : {}) },
        ipAddress: null,
        userAgent: null,
      })
      .catch(() => undefined);
    return view;
  }

  // --- Facturas de la plataforma + historial de pagos (lo que paga el tenant) ---

  /** Facturas que TrasterOS emite al tenant por su suscripción. */
  @Get('invoices')
  listInvoices(@CurrentUser() user: AuthenticatedUser): Promise<PlatformInvoiceDto[]> {
    return this.invoices.listForTenant(user.tenantId);
  }

  /** URL firmada del PDF de una factura del propio tenant. */
  @Get('invoices/:id/pdf')
  invoicePdf(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ url: string }> {
    return this.invoices.getPdfUrlForTenant(id, user.tenantId);
  }

  /**
   * Historial de pagos de la suscripción SaaS del tenant. Sin las notas internas
   * del equipo (la nota del pago, el motivo de una anulación o de un contracargo).
   */
  @Get('payments')
  async listPayments(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TenantSubscriptionPaymentDto[]> {
    const rows = await this.service.listSaasPayments(user.tenantId);
    return rows.map((p) => ({ ...p, description: null, voidReason: null }));
  }

  // --- Mandato SEPA (domiciliación directa de la cuota, autoservicio) ---

  /**
   * Mandato activo del tenant (null si no ha dado de alta ninguno). Envuelto
   * en `{mandate}` — un handler de Nest que devuelve `null` en crudo manda un
   * body VACÍO (Express `isNil` trata `null` como `undefined`), no el JSON
   * `null`; envolver evita ese hueco del framework.
   */
  @Get('sepa-mandate')
  async getSepaMandate(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ mandate: PlatformSepaMandateDto | null }> {
    return { mandate: await this.sepaMandate.getMandate(user.tenantId) };
  }

  /**
   * Próximo adeudo de la domiciliación: fecha, importe y desglose (null si no
   * se domicilia o no hay nada que cobrar). Envuelto, como el mandato.
   */
  @Get('sepa-mandate/next-debit')
  async sepaNextDebit(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ nextDebit: PlatformSepaNextDebitDto | null }> {
    return { nextDebit: await this.sepaRemittances.nextDebitFor(user.tenantId) };
  }

  /** Datos para mostrar la orden de domiciliación antes de firmarla. */
  @Get('sepa-mandate/terms')
  sepaMandateTerms(@CurrentUser() user: AuthenticatedUser): Promise<PlatformSepaMandateTermsDto> {
    return this.sepaMandate.terms(user.tenantId);
  }

  /** Da de alta (o reemplaza) el mandato: IBAN de la empresa y firma de la orden. */
  @Post('sepa-mandate')
  @HttpCode(HttpStatus.OK)
  createSepaMandate(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreatePlatformSepaMandateDto,
    @Req() req: Request,
  ): Promise<PlatformSepaMandateDto> {
    return this.sepaMandate.createMandate(user.tenantId, user.sub, body, {
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  /** PDF del mandato firmado (con su constancia). */
  @Get('sepa-mandate/document')
  async sepaMandateDocument(
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    const { filename, pdf } = await this.sepaMandate.mandatePdf(user.tenantId, {
      forTenant: true,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(pdf);
  }

  /** Cancela el mandato propio (bloqueado si el modo de cobro es 'sepa'). */
  @Delete('sepa-mandate')
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancelSepaMandate(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.sepaMandate.cancelMandate(user.tenantId, { by: 'tenant', userId: user.sub });
  }
}
