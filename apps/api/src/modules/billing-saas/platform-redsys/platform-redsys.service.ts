import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  addonPaymentDescription,
  isValidRedsysSecretKey,
  madridDayKey,
  redsysCardExpiry,
} from '@storageos/shared';

import { CryptoService } from '../../../common/crypto/crypto.service';
import { toCents } from '../../../common/money';
import { assertNotRecovering } from '../../../common/recovery/recovery-mode';
import { isStaging } from '../../../common/staging/staging';
import { sweep } from '../../../common/sweep';
import { claimAlert } from '../../admin/alert-state';
import { SuperAdminAuditService } from '../../admin/super-admin-audit.service';
import { AuditService } from '../../auth/audit.service';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import {
  RedsysChargeService,
  savedCardFromNotification,
} from '../../payments/redsys/redsys-charge.service';
import { decideRedsysNotice, readRedsysRestResponse } from '../../payments/redsys/redsys-decision';
import {
  decodeMerchantParameters,
  encodeMerchantParameters,
  generateRedsysOrder,
  REDSYS_ENDPOINTS,
  REDSYS_REST_ENDPOINTS,
  REDSYS_SIGNATURE_VERSION,
  signRequest,
  verifyNotification,
} from '../../payments/redsys/redsys-signature';
import { BillingSaasService } from '../billing-saas.service';
import {
  addMonthsUtc,
  chargeForPeriods,
  currentRedsysAttempts,
  REDSYS_UNANSWERED_AFTER_MS,
  type SubscriptionDue,
} from '../platform-due';
import { readableCardError } from '../platform-dunning-message';
import { PlatformPaymentPromisesService } from '../platform-payment-promises.service';
import { SaasAddonsService } from '../saas-addons.service';
import { subscriptionDueOf } from '../subscription-due.loader';
import { assertTenantFiscalData } from '../tenant-fiscal-data';

import { PlatformRedsysCardNoticesService } from './platform-redsys-card-notices.service';
import {
  AUTO_CHARGE_MAX_ATTEMPTS,
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from './platform-redsys-schedule';

import type { Env } from '../../../config/env.schema';
import type {
  RedsysPayMethod,
  RedsysRedirectDto,
  RedsysSettingsDto,
  RedsysTestResultDto,
  TenantRedsysPaymentOptionsDto,
  TestRedsysSettingsInput,
  UpdateRedsysSettingsInput,
} from '@storageos/shared';

/** AAD fijo para la clave del TPV de la plataforma (sin scope de tenant). */
const SECRET_AAD = 'platform-redsys-settings';

export {
  AUTO_CHARGE_CRON_HOUR,
  AUTO_CHARGE_MAX_ATTEMPTS,
  AUTO_CHARGE_RETRY_DAYS,
  AUTO_CHARGE_TIMEZONE,
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from './platform-redsys-schedule';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const REST_TIMEOUT_MS = 20_000;
/** Una orden de pago a mano más antigua no se reutiliza (el precio puede haber cambiado). */
const ORDER_REUSE_MS = 24 * HOUR_MS;
/** Cobrado sin registrar: se reintenta el registro pasado este tiempo. */
const REGISTER_RETRY_AFTER_MS = 15 * 60_000;
/** Número de pedido de Redsys: 4 a 12 caracteres alfanuméricos. */
const ORDER_RE = /^[0-9A-Za-z]{4,12}$/;

interface ResolvedSettings {
  merchantCode: string;
  terminal: string;
  secretKey: string;
  environment: 'test' | 'live';
  enabled: boolean;
  bizumEnabled: boolean;
  cardOnFileEnabled: boolean;
}

interface OrderRow {
  order: string;
  tenantId: string;
  amountCents: number;
  payMethod: string | null;
  kind: string;
  months: number;
  saveCard?: boolean;
  includesAddons?: boolean;
  createdAt?: Date;
  couponId?: string | null;
  couponDiscountCents?: number | null;
  couponPeriods?: number | null;
  /** Pago de un extra que se cobra aparte (null = cuota). */
  tenantAddonId?: string | null;
  addonDueAt?: Date | null;
  addonName?: string | null;
}

/**
 * TPV virtual (Redsys) de la plataforma: el tenant paga su suscripción con
 * tarjeta o Bizum desde Ajustes → Suscripción. Mismo protocolo que el Redsys
 * de los tenants (`payments/redsys`), con su propia configuración y su propio
 * aviso (`/webhooks/redsys/platform`). El pago confirmado se registra como un
 * pago más de la suscripción (`recordManualPayment`): extiende el periodo,
 * emite la factura y saca al tenant del impago.
 *
 * Solo para tenants que pagan a mano o con la tarjeta guardada (sin Stripe ni
 * domiciliación SEPA): en esos modos el cobro ya va solo y se cobraría dos
 * veces.
 */
@Injectable()
export class PlatformRedsysService {
  private readonly logger = new Logger(PlatformRedsysService.name);
  /**
   * Sin red en tests: una referencia `stub-decline…` se deniega,
   * `stub-noresponse…` no contesta. Nunca en producción (aprobaría cobros sin
   * cobrar nada).
   */
  private readonly stub =
    process.env.NODE_ENV === 'test' ||
    (process.env.REDSYS_MODE === 'stub' && (process.env.NODE_ENV !== 'production' || isStaging()));

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService<Env, true>,
    private readonly billing: BillingSaasService,
    private readonly addons: SaasAddonsService,
    private readonly promises: PlatformPaymentPromisesService,
    private readonly audit: AuditService,
    private readonly superAdminAudit: SuperAdminAuditService,
    private readonly cardNotices: PlatformRedsysCardNoticesService,
    private readonly redsysCharge: RedsysChargeService,
  ) {
    if (!this.stub && process.env.REDSYS_MODE === 'stub') {
      this.logger.error('REDSYS_MODE=stub se ignora en producción: el TPV cobra de verdad.');
    }
  }

  // ------------------------------ ajustes ------------------------------

  async getSettings(): Promise<RedsysSettingsDto> {
    const [row, autoChargeTenants, autoChargeTenantList] = await Promise.all([
      this.admin.platformRedsysSettings.findFirst(),
      this.autoChargeTenantCount(),
      this.admin.tenant.findMany({
        where: this.autoChargeTenantWhere(),
        orderBy: { name: 'asc' },
        take: 30,
        select: { id: true, name: true },
      }),
    ]);
    return {
      merchantCode: row?.merchantCode ?? '',
      terminal: row?.terminal ?? '1',
      environment: (row?.environment as 'test' | 'live') ?? 'test',
      enabled: row?.enabled ?? false,
      bizumEnabled: row?.bizumEnabled ?? false,
      hasSecretKey: !!row?.secretKeyEncrypted,
      cardOnFileEnabled: row?.cardOnFileEnabled ?? false,
      autoChargeTenants,
      autoChargeTenantList,
    };
  }

  /** Tenants que se cobran solos con su tarjeta guardada (condición de Prisma). */
  autoChargeTenantWhere() {
    return {
      deletedAt: null,
      status: { not: 'cancelled' as const },
      platformRedsysCard: { isNot: null },
      subscription: { billingMode: 'redsys' },
    };
  }

  /** Tenants que se cobran solos con la tarjeta guardada. */
  private autoChargeTenantCount(): Promise<number> {
    return this.admin.tenant.count({ where: this.autoChargeTenantWhere() });
  }

  async updateSettings(
    input: UpdateRedsysSettingsInput,
    meta: {
      superAdminId?: string | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    } = {},
  ): Promise<RedsysSettingsDto> {
    const existing = await this.admin.platformRedsysSettings.findFirst();
    const secretKeyEncrypted = input.secretKey
      ? this.crypto.encryptString(input.secretKey, SECRET_AAD)
      : (existing?.secretKeyEncrypted ?? null);
    if (input.enabled && !secretKeyEncrypted) {
      throw new BadRequestException({
        code: 'redsys_secret_required',
        message: 'Necesitas la clave secreta del TPV para activarlo',
      });
    }
    // Una clave guardada antes de validar el formato: no se puede activar con ella.
    if (input.enabled && !input.secretKey && existing?.secretKeyEncrypted) {
      const current = this.crypto.decryptString(existing.secretKeyEncrypted, SECRET_AAD);
      if (!isValidRedsysSecretKey(current)) {
        throw new BadRequestException({
          code: 'redsys_secret_invalid',
          message:
            'La clave guardada no es una clave SHA-256 del TPV (32 caracteres). Vuelve a escribirla.',
        });
      }
    }
    const data = {
      merchantCode: input.merchantCode,
      terminal: input.terminal,
      secretKeyEncrypted,
      environment: input.environment,
      enabled: input.enabled,
      bizumEnabled: input.enabled && input.bizumEnabled,
      cardOnFileEnabled: input.enabled && input.cardOnFileEnabled,
    };
    if (existing) {
      await this.admin.platformRedsysSettings.update({ where: { id: existing.id }, data });
    } else {
      await this.admin.platformRedsysSettings.create({ data });
    }
    // Qué cambió (sin la clave: solo si se cambió).
    const before = {
      merchantCode: existing?.merchantCode ?? null,
      terminal: existing?.terminal ?? null,
      environment: existing?.environment ?? null,
      enabled: existing?.enabled ?? false,
      bizumEnabled: existing?.bizumEnabled ?? false,
      cardOnFileEnabled: existing?.cardOnFileEnabled ?? false,
    };
    const after = {
      merchantCode: data.merchantCode,
      terminal: data.terminal,
      environment: data.environment,
      enabled: data.enabled,
      bizumEnabled: data.bizumEnabled,
      cardOnFileEnabled: data.cardOnFileEnabled,
    };
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(after) as (keyof typeof after)[]) {
      if (before[key] !== after[key]) changed[key] = { from: before[key], to: after[key] };
    }
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId ?? null,
      action: 'admin.platform_redsys.settings_updated',
      targetType: 'platform_redsys_settings',
      changes: { ...changed, secretKeyChanged: !!input.secretKey },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.getSettings();
  }

  /**
   * «Probar TPV»: comprueba el comercio, el terminal y la clave con Redsys sin
   * cobrar nada (devolución de 0,01 € de un pedido que no existe; SIS0054 =
   * datos correctos). Usa lo escrito en el formulario y, lo que no venga, lo
   * guardado. Simulado con `NODE_ENV=test` o `REDSYS_MODE=stub`.
   */
  async testTpv(
    input: TestRedsysSettingsInput,
    meta: {
      superAdminId?: string | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    } = {},
  ): Promise<RedsysTestResultDto> {
    const row = await this.admin.platformRedsysSettings.findFirst();
    let savedKey: string | null = null;
    if (row?.secretKeyEncrypted) {
      try {
        savedKey = this.crypto.decryptString(row.secretKeyEncrypted, SECRET_AAD);
      } catch {
        savedKey = null;
      }
    }
    const secretKey = input.secretKey || savedKey;
    if (!secretKey) {
      throw new BadRequestException({
        code: 'redsys_secret_required',
        message: 'Escribe la clave secreta del TPV para poder probarlo.',
      });
    }
    const merchantCode = input.merchantCode || row?.merchantCode || '';
    if (!merchantCode) {
      throw new BadRequestException({
        code: 'redsys_merchant_required',
        message: 'Escribe el código de comercio (FUC) para poder probar el TPV.',
      });
    }
    const result = await this.redsysCharge.testCredentials({
      merchantCode,
      terminal: input.terminal || row?.terminal || '1',
      environment: input.environment ?? ((row?.environment as 'test' | 'live') || 'test'),
      secretKey,
    });
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId ?? null,
      action: 'admin.platform_redsys.tested',
      targetType: 'platform_redsys_settings',
      changes: {
        ok: result.ok,
        status: result.status,
        code: result.code,
        unsavedKey: !!input.secretKey,
      },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return result;
  }

  async resolved(): Promise<ResolvedSettings | null> {
    const row = await this.admin.platformRedsysSettings.findFirst();
    if (!row?.secretKeyEncrypted || !row.merchantCode) return null;
    const secretKey = this.crypto.decryptString(row.secretKeyEncrypted, SECRET_AAD);
    // Con una clave imposible no se puede firmar: mejor «no configurado» que un 500.
    if (!isValidRedsysSecretKey(secretKey)) {
      this.logger.error('[redsys-platform] la clave guardada del TPV no es válida (32 caracteres)');
      return null;
    }
    return {
      merchantCode: row.merchantCode,
      terminal: row.terminal,
      secretKey,
      // En staging, el TPV de pruebas aunque alguien ponga «real».
      environment: isStaging() ? 'test' : (row.environment as 'test' | 'live'),
      enabled: row.enabled,
      bizumEnabled: row.bizumEnabled,
      cardOnFileEnabled: row.cardOnFileEnabled,
    };
  }

  // --------------------------- pago del tenant ---------------------------

  /** Qué puede pagar el tenant con el TPV de la plataforma y cuánto. */
  async paymentOptions(tenantId: string): Promise<TenantRedsysPaymentOptionsDto> {
    const [cfg, sub, tenant, card] = await Promise.all([
      this.resolved(),
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: { plan: { select: { name: true, priceMonthly: true, includedUnits: true } } },
      }),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { billingExempt: true, status: true, deletedAt: true },
      }),
      this.admin.platformRedsysCard.findUnique({ where: { tenantId } }),
    ]);
    const cardMode = sub?.billingMode === 'redsys' && !!card;
    // Con una bajada de plan programada (decisión M6), lo que paga desde el fin
    // del periodo es ya del plan nuevo: se nombra ese.
    const scheduledPlan =
      sub?.scheduledPlanId && !sub.stripeSubscriptionId
        ? await this.admin.subscriptionPlan.findUnique({
            where: { id: sub.scheduledPlanId },
            select: { name: true },
          })
        : null;
    const base: TenantRedsysPaymentOptionsDto = {
      available: false,
      cardEnabled: false,
      bizumEnabled: false,
      amount: 0,
      currency: 'EUR',
      monthsOwed: 1,
      maxMonths: 1,
      currentPeriodEnd: sub?.currentPeriodEnd.toISOString() ?? null,
      pastDue: sub?.status === 'past_due',
      planName: scheduledPlan?.name ?? sub?.plan.name ?? null,
      cardOnFileAvailable: false,
      autoCharge: false,
      // La tarjeta guardada se ve (y se puede quitar) aunque el TPV esté apagado.
      autoChargePaused: cardMode && !(cfg?.enabled && cfg.cardOnFileEnabled),
      savedCard: card
        ? {
            last4: card.last4,
            brand: card.brand,
            expMonth: card.expMonth,
            expYear: card.expYear,
            // El motivo en palabras («Denegada por el banco (0190)» → «el banco…»).
            lastError: readableCardError(card.lastError),
            ...cardExpiryOf(card.expMonth, card.expYear),
          }
        : null,
      monthOptions: [],
      monthOptionsWithCard: [],
      pendingCharge: null,
      reason: null,
    };
    if (!sub) return { ...base, reason: 'no_subscription' };
    // Dado de baja: no puede pagar (que nos escriba).
    if (tenant?.deletedAt || tenant?.status === 'cancelled' || sub.status === 'cancelled') {
      return { ...base, reason: 'cancelled' };
    }
    if (tenant?.billingExempt) return { ...base, reason: 'exempt' };
    if (!cfg?.enabled) return { ...base, reason: 'not_configured' };
    // Domiciliado: solo puede pagar con tarjeta lo que es impago (adeudos
    // devueltos o, si salió de las remesas, todo lo vencido), y nunca con un
    // adeudo en el banco (se cobraría dos veces). Lo demás lo cobra la remesa.
    let sepaArrears = 0;
    if (sub.billingMode === 'sepa') {
      const sepaDue = await this.dueFor(tenantId);
      const o = sepaDue?.overdue;
      if (!o || o.pendingAmount <= 0 || o.installments.some((i) => i.inBank)) {
        return { ...base, reason: 'not_manual' };
      }
      sepaArrears = o.installments.filter((i) => !i.awaitingRemittance).length;
      if (sepaArrears === 0) return { ...base, reason: 'not_manual' };
    } else if (sub.billingMode !== 'manual' && sub.billingMode !== 'redsys') {
      return { ...base, reason: 'not_manual' };
    }
    const due = await this.dueFor(tenantId);
    const charge = due ? chargeForPeriods(due, 1) : null;
    if (!due || !charge || charge.gross <= 0) return { ...base, reason: 'free_plan' };
    const now = new Date();
    // Las cuotas que debe (la misma cuenta que Cobros pendientes). En solo
    // lectura no debe nada atrás: paga desde hoy.
    const monthsOwed = sepaArrears > 0 ? sepaArrears : (due.overdue?.periods ?? 1);
    // Un plan por trastero se paga mes a mes (los trasteros cambian): como
    // mucho, lo que debe. Domiciliado: solo lo impagado.
    const maxMonths =
      sepaArrears > 0 ? sepaArrears : sub.plan.includedUnits != null ? Math.max(1, monthsOwed) : 12;
    const options = (d: SubscriptionDue) =>
      Array.from({ length: maxMonths }, (_, i) => ({
        months: i + 1,
        amount: chargeForPeriods(d, i + 1).total,
      }));
    const monthOptions = options(due);
    // Guardando la tarjeta, la cuota pasa a llevar también los extras.
    const withCardDue =
      cfg.cardOnFileEnabled && sub.billingMode === 'manual' && sepaArrears === 0
        ? await this.dueFor(tenantId, { asBillingMode: 'redsys', syncUnits: false })
        : null;
    return {
      ...base,
      available: true,
      cardEnabled: true,
      bizumEnabled: cfg.bizumEnabled,
      // Domiciliado: un pago suelto; la cuota la sigue cobrando la remesa.
      cardOnFileAvailable: cfg.cardOnFileEnabled && sepaArrears === 0,
      sepaArrears: sepaArrears > 0,
      autoCharge: cardMode && cfg.cardOnFileEnabled,
      amount: charge.total,
      monthsOwed,
      maxMonths,
      monthOptions,
      monthOptionsWithCard: withCardDue ? options(withCardDue) : monthOptions,
      pendingCharge: cardMode ? await this.pendingChargeOf(tenantId, sub, due, now) : null,
      // En solo lectura el mes que paga empieza hoy.
      ...(sub.status === 'expired' ? { currentPeriodEnd: now.toISOString() } : {}),
      reason: null,
    };
  }

  /** El cobro automático en marcha (para que el tenant no vea una fecha pasada sin más). */
  private async pendingChargeOf(
    tenantId: string,
    sub: { currentPeriodEnd: Date },
    due: SubscriptionDue,
    now: Date,
  ): Promise<TenantRedsysPaymentOptionsDto['pendingCharge']> {
    const collecting = due.overdue?.collecting;
    if (collecting === 'redsys_charging') return { state: 'charging', nextAttemptAt: null };
    if (collecting === 'redsys_unanswered') return { state: 'unanswered', nextAttemptAt: null };
    if (collecting !== 'redsys_retrying') return null;
    const attempts = await this.periodAttempts(tenantId, sub.currentPeriodEnd);
    const last = attempts[0];
    const from = last ? autoChargeRetryFrom(last.createdAt) : now;
    return {
      state: 'retrying',
      nextAttemptAt: nextAutoChargeRun(from > now ? from : now).toISOString(),
    };
  }

  /**
   * Formulario firmado para pagar uno o varios meses de la suscripción en el
   * TPV de la plataforma. Una orden pendiente por tenant: un doble clic
   * reutiliza la misma si el importe no ha cambiado.
   */
  async createRedirect(
    tenantId: string,
    opts: {
      payMethod?: RedsysPayMethod | undefined;
      saveCard?: boolean | undefined;
      /** Meses que paga de una vez (por defecto, uno). */
      months?: number | undefined;
    },
  ): Promise<RedsysRedirectDto> {
    assertNotRecovering();
    const cfg = await this.resolved();
    const options = await this.paymentOptions(tenantId);
    if (!cfg || !options.available) {
      throw new BadRequestException({
        code:
          options.reason === 'not_configured'
            ? 'redsys_not_enabled'
            : options.reason === 'cancelled'
              ? 'tenant_cancelled'
              : 'redsys_not_available',
        message:
          options.reason === 'not_manual'
            ? 'Tu suscripción ya se cobra sola (tarjeta o domiciliación).'
            : options.reason === 'cancelled'
              ? 'Tu cuenta está dada de baja. Si quieres volver, contacta con nosotros.'
              : 'El pago con tarjeta no está disponible para tu suscripción.',
      });
    }
    if (opts.payMethod === 'bizum' && !cfg.bizumEnabled) {
      throw new BadRequestException({
        code: 'bizum_not_enabled',
        message: 'El pago con Bizum no está activo',
      });
    }
    // Sin razón social, NIF válido y domicilio, la factura saldría sin ellos.
    await assertTenantFiscalData(this.admin, tenantId);
    const months = Math.min(options.maxMonths, Math.max(1, Math.floor(opts.months ?? 1)));
    const payMethod = opts.payMethod ?? null;
    // Guardar la tarjeta para cobrar sola cada mes (solo tarjeta, si el banco lo permite).
    // Un domiciliado con impago paga suelto: su cuota la sigue cobrando la remesa.
    const saveCard =
      !!opts.saveCard &&
      options.cardOnFileAvailable &&
      cfg.cardOnFileEnabled &&
      payMethod !== 'bizum';
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingMode: true },
    });
    // Al guardar la tarjeta, desde este pago la cuota lleva los extras (van con
    // el cobro automático y dejan de tener cobro aparte): se cobran ya.
    const includesAddons = saveCard && sub?.billingMode === 'manual';
    // Lo que se cobra: las cuotas que paga, con el cupón vigente en las que le queden.
    const due = await this.dueFor(tenantId, {
      ...(includesAddons ? { asBillingMode: 'redsys' } : {}),
    });
    const charge = due ? chargeForPeriods(due, months) : null;
    const amountCents = toCents(charge?.total ?? options.amount * months);
    const coupon =
      due?.coupon && charge && charge.discount > 0
        ? {
            couponId: due.coupon.couponId,
            couponDiscountCents: toCents(charge.discount),
            couponPeriods: charge.couponPeriods,
          }
        : { couponId: null, couponDiscountCents: null, couponPeriods: null };

    // Cupón del 100 %: el periodo avanza y el cupón cuenta, sin ir al banco.
    // Solo lo que ya toca pagar (lo vencido o la próxima cuota si vence en un
    // mes): antes se podían adelantar 12 meses gratis cada minuto.
    if (amountCents <= 0) {
      const owed = due?.overdue?.periods ?? 0;
      const nextAt = due?.nextCharge?.date ?? null;
      const soon = !!nextAt && nextAt.getTime() <= Date.now() + 31 * 86_400_000;
      // En prueba o en solo lectura es el primer pago (empieza ya).
      if (due?.charging && owed === 0 && !soon) {
        throw new BadRequestException({
          code: 'nothing_to_pay',
          message: 'Tu próxima cuota no vence todavía: no hay nada que pagar.',
        });
      }
      await this.registerWithoutCharge(tenantId, Math.max(1, owed), coupon, 'redirect');
      return {
        url: '',
        signatureVersion: REDSYS_SIGNATURE_VERSION,
        merchantParameters: '',
        signature: '',
        paidWithoutCharge: true,
      };
    }

    const reuseAfter = new Date(Date.now() - ORDER_REUSE_MS);
    const orderRow = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform-redsys:${tenantId}`}))`;
      const existing = await tx.platformRedsysOrder.findFirst({
        // Las órdenes de un extra van aparte (pagarlo no anula la de la cuota).
        where: { tenantId, status: 'pending', tenantAddonId: null, addonDueAt: null },
        orderBy: { createdAt: 'desc' },
      });
      if (
        existing &&
        existing.createdAt > reuseAfter &&
        existing.amountCents === amountCents &&
        existing.payMethod === payMethod &&
        existing.saveCard === saveCard &&
        existing.includesAddons === includesAddons &&
        existing.months === months &&
        existing.couponId === coupon.couponId
      ) {
        return existing;
      }
      if (existing) {
        await tx.platformRedsysOrder.update({
          where: { order: existing.order },
          data: { status: 'replaced' },
        });
      }
      return tx.platformRedsysOrder.create({
        data: {
          order: generateRedsysOrder(),
          tenantId,
          amountCents,
          payMethod,
          saveCard,
          includesAddons,
          months,
          status: 'pending',
          ...coupon,
        },
      });
    });

    const webBase = this.config.get('WEB_BASE_URL', { infer: true });
    const apiBase = this.config.get('API_BASE_URL', { infer: true });
    const params: Record<string, string> = {
      DS_MERCHANT_AMOUNT: String(orderRow.amountCents),
      DS_MERCHANT_ORDER: orderRow.order,
      DS_MERCHANT_MERCHANTCODE: cfg.merchantCode,
      DS_MERCHANT_CURRENCY: '978',
      DS_MERCHANT_TRANSACTIONTYPE: '0',
      DS_MERCHANT_TERMINAL: cfg.terminal,
      DS_MERCHANT_MERCHANTURL: `${apiBase}/webhooks/redsys/platform`,
      DS_MERCHANT_URLOK: `${webBase}/settings/saas-billing?redsys=ok`,
      DS_MERCHANT_URLKO: `${webBase}/settings/saas-billing?redsys=ko`,
      DS_MERCHANT_PRODUCTDESCRIPTION: `Suscripción TrasterOS · ${options.planName ?? ''}${
        orderRow.months > 1 ? ` · ${orderRow.months} meses` : ''
      }`
        .trim()
        .slice(0, 125),
      // 'z' = Bizum, 'C' = tarjeta; sin el campo el TPV ofrece lo que tenga activo.
      ...(payMethod ? { DS_MERCHANT_PAYMETHODS: payMethod === 'bizum' ? 'z' : 'C' } : {}),
      // Pago por referencia: Redsys guarda la tarjeta y la devuelve en el aviso.
      ...(orderRow.saveCard
        ? {
            DS_MERCHANT_PAYMETHODS: 'C',
            DS_MERCHANT_IDENTIFIER: 'REQUIRED',
            DS_MERCHANT_COF_INI: 'S',
            DS_MERCHANT_COF_TYPE: 'R',
          }
        : {}),
    };
    const merchantParameters = encodeMerchantParameters(params);
    return {
      url: REDSYS_ENDPOINTS[cfg.environment],
      signatureVersion: REDSYS_SIGNATURE_VERSION,
      merchantParameters,
      signature: signRequest(merchantParameters, orderRow.order, cfg.secretKey),
    };
  }

  /**
   * Cuota sin nada que cobrar (cupón del 100 %): se registra el pago de 0 € —
   * avanza el periodo y cuenta el uso del cupón— sin pasar por el banco. Queda
   * una orden `paid` para que la tarea del cobro automático no lo intente.
   */
  private async registerWithoutCharge(
    tenantId: string,
    months: number,
    coupon: {
      couponId: string | null;
      couponDiscountCents: number | null;
      couponPeriods: number | null;
    },
    kind: 'redirect' | 'auto',
  ): Promise<void> {
    // Doble clic: una cuota sin cobro por minuto.
    const recent = await this.admin.platformRedsysOrder.count({
      where: {
        tenantId,
        kind,
        amountCents: 0,
        status: 'paid',
        createdAt: { gte: new Date(Date.now() - 60_000) },
      },
    });
    if (recent > 0) return;
    const orderRow = await this.admin.platformRedsysOrder.create({
      data: {
        order: generateRedsysOrder(),
        tenantId,
        amountCents: 0,
        payMethod: null,
        kind,
        months,
        status: 'paid',
        paidAt: new Date(),
        dsResponse: 'sin cobro',
        ...coupon,
      },
    });
    await this.recordPayment(orderRow);
  }

  /** Aviso servidor a servidor de Redsys para un pago de suscripción. */
  async handleNotification(body: {
    Ds_MerchantParameters?: string | undefined;
    Ds_Signature?: string | undefined;
  }): Promise<void> {
    const mp = body.Ds_MerchantParameters;
    const sig = body.Ds_Signature;
    if (!mp || !sig) {
      this.logger.warn('[redsys-platform] aviso sin parámetros o firma');
      return;
    }
    let order = '';
    try {
      const decoded = decodeMerchantParameters(mp);
      order = decoded.Ds_Order ?? decoded.DS_ORDER ?? '';
    } catch {
      this.logger.warn('[redsys-platform] aviso con parámetros ilegibles');
      return;
    }
    if (!ORDER_RE.test(order)) {
      this.logger.warn('[redsys-platform] aviso con un número de pedido no válido');
      return;
    }
    const orderRow = await this.admin.platformRedsysOrder.findUnique({ where: { order } });
    if (!orderRow) {
      this.logger.warn(`[redsys-platform] pedido ${order} desconocido`);
      await this.recordNotification(order, 'unknown_order', false);
      return;
    }
    const cfg = await this.resolved();
    if (!cfg) {
      await this.recordNotification(order, 'no_key', true);
      this.logger.error('[redsys-platform] sin configuración del TPV; no se verifica');
      await this.notifyReview(
        orderRow,
        'Llegó el aviso del banco de un pedido pero el TPV no tiene una clave válida para comprobarlo. Comprueba el pedido en el panel del banco y revisa los datos del TPV.',
      );
      return;
    }
    const { valid, params } = verifyNotification(mp, sig, cfg.secretKey);
    if (!valid) {
      this.logger.error(`[redsys-platform] firma no válida en el pedido ${order}`);
      await this.recordNotification(order, 'bad_signature', true);
      // Con la clave cambiada, los pagos en vuelo quedarían cobrados sin registrar.
      await this.notifyReview(
        orderRow,
        'Llegó un aviso del banco con una firma que no cuadra con la clave del TPV (¿se cambió la clave?). No se ha registrado nada: comprueba el pedido en el panel del banco.',
      );
      return;
    }
    const decision = decideRedsysNotice({
      side: 'platform',
      params,
      amountCents: orderRow.amountCents,
      cfg,
    });
    const { dsResponse } = decision;

    // Lo que dice el aviso tiene que ser lo de la orden (importe, comercio,
    // terminal y moneda; los que vengan).
    if (decision.action === 'mismatch') {
      this.logger.error(
        `[redsys-platform] pedido ${order}: el aviso no cuadra (${decision.mismatch})`,
      );
      await this.recordNotification(order, 'mismatch', true);
      await this.notifyReview(
        orderRow,
        `El aviso del banco del pedido no cuadra con lo que se pidió (${decision.mismatch}). No se ha registrado: compruébalo en el panel del banco.`,
      );
      return;
    }

    const approved = decision.action === 'approve';
    await this.recordNotification(order, approved ? 'approved' : 'denied', true);
    // Solo la primera notificación cambia el estado (Redsys puede reenviarla).
    const { count } = await this.admin.platformRedsysOrder.updateMany({
      where: { order, status: { in: decision.from } },
      data: {
        status: approved ? 'paid' : 'failed',
        dsResponse,
        ...(approved ? { paidAt: new Date() } : {}),
      },
    });
    if (count === 0) return;
    if (!approved) {
      if (orderRow.kind === 'auto')
        await this.autoChargeFailed(orderRow.tenantId, `Redsys ${dsResponse}`, {
          notifyTenant: true,
          amountCents: orderRow.amountCents,
        });
      return;
    }
    if (orderRow.status === 'failed') {
      await this.notifyReview(
        orderRow,
        `El banco aprobó un pedido que antes había denegado (o que se marcó como no cobrado). Se registra el pago; si ya se había cobrado de otra forma, devuélvelo.`,
      );
    }
    // Un tenant dado de baja no puede pagar: el dinero se devuelve a mano.
    const tenant = await this.admin.tenant.findUnique({
      where: { id: orderRow.tenantId },
      select: { status: true, deletedAt: true },
    });
    if (tenant?.status === 'cancelled' || tenant?.deletedAt) {
      await this.admin.platformRedsysOrder.update({
        where: { order },
        data: { registerError: 'tenant_cancelled' },
      });
      await this.notifyReview(
        orderRow,
        'Un tenant dado de baja ha pagado la suscripción con tarjeta. No se ha registrado: devuélvele el dinero desde el panel del banco o reactívalo y registra el pago a mano.',
      );
      return;
    }
    if (orderRow.saveCard) await this.saveCard(orderRow.tenantId, params);
    await this.recordPayment(orderRow);
    if (
      orderRow.kind === 'redirect' &&
      orderRow.createdAt.getTime() < Date.now() - ORDER_REUSE_MS
    ) {
      await this.notifyReview(
        orderRow,
        'Se ha pagado un pedido de más de un día (con el importe y los meses de entonces). Comprueba que cuadra con su plan actual.',
      );
    }
  }

  /**
   * Anota el aviso del banco: en la orden (cuándo llegó) y como el último aviso
   * del TPV (lo enseña la actividad del TPV). Nunca rompe el aviso.
   */
  private async recordNotification(
    order: string,
    result: 'approved' | 'denied' | 'bad_signature' | 'unknown_order' | 'mismatch' | 'no_key',
    known: boolean,
  ): Promise<void> {
    const at = new Date();
    try {
      await this.admin.platformRedsysSettings.updateMany({
        data: {
          lastNotificationAt: at,
          lastNotificationOrder: order,
          lastNotificationResult: result,
        },
      });
      if (known) {
        await this.admin.platformRedsysOrder.updateMany({
          where: { order },
          data: { notifiedAt: at },
        });
      }
    } catch (err) {
      this.logger.warn(
        `[redsys-platform] no se pudo anotar el aviso ${order}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Registra el pago de la suscripción de una orden cobrada (una sola vez). Si
   * falla, la orden queda cobrada sin registrar (`registerError`): la tarea lo
   * vuelve a intentar —el registro, nunca el cargo— y el super admin recibe el
   * aviso.
   */
  private async recordPayment(orderRow: OrderRow): Promise<boolean> {
    if (orderRow.addonDueAt) return this.recordAddonPayment(orderRow);
    const order = orderRow.order;
    const how =
      orderRow.kind === 'auto'
        ? 'Cobro automático con tarjeta (Redsys)'
        : orderRow.amountCents === 0
          ? 'Cuota sin cobro (cupón)'
          : `${orderRow.payMethod === 'bizum' ? 'Bizum' : 'Tarjeta'} (Redsys)`;
    const description = `${how}${orderRow.months > 1 ? ` · ${orderRow.months} meses` : ''} · pedido ${order}`;
    try {
      // ¿Ya se registró (el pago se creó pero no se enlazó a la orden)?
      const already = await this.admin.tenantSubscriptionPayment.findFirst({
        where: {
          tenantId: orderRow.tenantId,
          provider: 'redsys',
          description: { endsWith: `pedido ${order}` },
        },
        select: { id: true },
      });
      if (already) {
        await this.admin.platformRedsysOrder.update({
          where: { order },
          data: { paymentId: already.id, registerError: null },
        });
        return true;
      }
      const [subBefore, tenantBefore] = await Promise.all([
        this.admin.tenantSubscription.findUnique({
          where: { tenantId: orderRow.tenantId },
          select: { cancelRequestedAt: true, billingMode: true },
        }),
        this.admin.tenant.findUnique({
          where: { id: orderRow.tenantId },
          select: { name: true, cancelScheduledAt: true, status: true },
        }),
      ]);
      const payment = await this.billing.recordManualPayment({
        tenantId: orderRow.tenantId,
        provider: 'redsys',
        amount: orderRow.amountCents / 100,
        currency: 'EUR',
        durationMonths: orderRow.months,
        extendsPeriod: true,
        // El TPV cobra meses: la cuota queda mensual (antes un tenant anual
        // pagaba meses y seguía «anual»).
        billingCycle: 'monthly',
        dedupe: false,
        description,
        // El cupón que se aplicó al preparar la orden: solo se anota su uso.
        ...(orderRow.couponId && orderRow.couponDiscountCents
          ? {
              appliedCoupon: {
                couponId: orderRow.couponId,
                discount: orderRow.couponDiscountCents / 100,
                periods: orderRow.couponPeriods ?? 1,
              },
            }
          : {}),
      });
      await this.admin.platformRedsysOrder.update({
        where: { order },
        data: { paymentId: payment.id, registerError: null },
      });
      if (orderRow.kind === 'auto') {
        await this.admin.platformRedsysCard.updateMany({
          where: { tenantId: orderRow.tenantId },
          data: { lastError: null },
        });
      }
      // Pagó los extras con la cuota pero sigue pagando a mano (no se guardó la
      // tarjeta): su próximo cobro aparte pasa al final de lo pagado.
      if (orderRow.includesAddons && payment.periodStart && payment.periodEnd) {
        await this.advanceAddonsIfManual(
          orderRow.tenantId,
          new Date(payment.periodStart),
          new Date(payment.periodEnd),
        );
      }
      await this.afterPaymentCancellation(orderRow, subBefore, tenantBefore);
      return true;
    } catch (err) {
      // El dinero ya está cobrado: que no quede solo en un log.
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.error(`[redsys-platform] pedido ${order} cobrado pero sin registrar: ${reason}`);
      await this.admin.platformRedsysOrder
        .update({ where: { order }, data: { registerError: reason.slice(0, 500) } })
        .catch(() => undefined);
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_redsys.payment_unapplied',
            title: 'Pago de suscripción por Redsys sin registrar',
            body: `Se cobraron ${(orderRow.amountCents / 100).toFixed(2)} € (pedido ${order}) pero no se pudo registrar el pago: ${reason}. Se reintentará el registro (no el cobro); si sigue fallando, regístralo a mano en la ficha del tenant.`,
            link: `/admin/tenants/${orderRow.tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
      return false;
    }
  }

  // ------------------------------------------------ extras cobrados aparte

  /**
   * Formulario firmado para pagar con tarjeta o Bizum lo que el tenant debe
   * de un extra que se cobra aparte (mejora 6): todos los meses vencidos de
   * ese extra, también la deuda de uno suspendido o cancelado. Vale cualquiera
   * que sea la forma de pago de la cuota (el extra va aparte). Una orden
   * pendiente por extra: un doble clic reutiliza la misma.
   */
  async createAddonRedirect(
    tenantId: string,
    tenantAddonId: string,
    opts: { payMethod?: RedsysPayMethod | undefined },
  ): Promise<RedsysRedirectDto> {
    assertNotRecovering();
    const cfg = await this.resolved();
    if (!cfg?.enabled) {
      throw new BadRequestException({
        code: 'redsys_not_enabled',
        message: 'El pago con tarjeta no está disponible: págalo por transferencia.',
      });
    }
    if (opts.payMethod === 'bizum' && !cfg.bizumEnabled) {
      throw new BadRequestException({
        code: 'bizum_not_enabled',
        message: 'El pago con Bizum no está activo',
      });
    }
    const [tenant, row] = await Promise.all([
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, deletedAt: true, billingExempt: true },
      }),
      this.admin.tenantSubscriptionAddon.findFirst({
        where: { id: tenantAddonId, tenantId },
        include: { addon: { select: { name: true, isSystem: true } } },
      }),
    ]);
    if (!row || row.addon.isSystem) {
      throw new NotFoundException({ code: 'addon_not_found', message: 'Extra no encontrado' });
    }
    if (tenant?.deletedAt || tenant?.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_cancelled',
        message: 'Tu cuenta está dada de baja. Si quieres volver, contacta con nosotros.',
      });
    }
    const due = await this.dueFor(tenantId, { syncUnits: false });
    const owed = due?.addons.find((a) => a.id === tenantAddonId)?.overdue;
    if (tenant?.billingExempt || !owed || owed.amount <= 0 || !row.nextChargeAt) {
      throw new BadRequestException({
        code: 'nothing_to_pay',
        message: 'Este extra no tiene nada pendiente de pago.',
      });
    }
    await assertTenantFiscalData(this.admin, tenantId);
    const amountCents = toCents(owed.amount);
    const months = owed.periods;
    const payMethod = opts.payMethod ?? null;
    const dueAt = row.nextChargeAt;
    const reuseAfter = new Date(Date.now() - ORDER_REUSE_MS);
    const orderRow = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform-redsys-addon:${tenantAddonId}`}))`;
      const existing = await tx.platformRedsysOrder.findFirst({
        where: { tenantId, tenantAddonId, status: 'pending' },
        orderBy: { createdAt: 'desc' },
      });
      if (
        existing &&
        existing.createdAt > reuseAfter &&
        existing.amountCents === amountCents &&
        existing.payMethod === payMethod &&
        existing.months === months &&
        existing.addonDueAt?.getTime() === dueAt.getTime()
      ) {
        return existing;
      }
      if (existing) {
        await tx.platformRedsysOrder.update({
          where: { order: existing.order },
          data: { status: 'replaced' },
        });
      }
      return tx.platformRedsysOrder.create({
        data: {
          order: generateRedsysOrder(),
          tenantId,
          amountCents,
          payMethod,
          months,
          status: 'pending',
          tenantAddonId,
          addonDueAt: dueAt,
          addonName: row.addon.name,
        },
      });
    });
    const webBase = this.config.get('WEB_BASE_URL', { infer: true });
    const apiBase = this.config.get('API_BASE_URL', { infer: true });
    const params: Record<string, string> = {
      DS_MERCHANT_AMOUNT: String(orderRow.amountCents),
      DS_MERCHANT_ORDER: orderRow.order,
      DS_MERCHANT_MERCHANTCODE: cfg.merchantCode,
      DS_MERCHANT_CURRENCY: '978',
      DS_MERCHANT_TRANSACTIONTYPE: '0',
      DS_MERCHANT_TERMINAL: cfg.terminal,
      DS_MERCHANT_MERCHANTURL: `${apiBase}/webhooks/redsys/platform`,
      DS_MERCHANT_URLOK: `${webBase}/settings/saas-billing?addonpay=ok`,
      DS_MERCHANT_URLKO: `${webBase}/settings/saas-billing?addonpay=ko`,
      DS_MERCHANT_PRODUCTDESCRIPTION: `Extra TrasterOS · ${row.addon.name}${
        months > 1 ? ` · ${months} meses` : ''
      }`.slice(0, 125),
      ...(payMethod ? { DS_MERCHANT_PAYMETHODS: payMethod === 'bizum' ? 'z' : 'C' } : {}),
    };
    const merchantParameters = encodeMerchantParameters(params);
    return {
      url: REDSYS_ENDPOINTS[cfg.environment],
      signatureVersion: REDSYS_SIGNATURE_VERSION,
      merchantParameters,
      signature: signRequest(merchantParameters, orderRow.order, cfg.secretKey),
    };
  }

  /**
   * Registra el pago de un extra cobrado en el TPV (una sola vez): adelanta su
   * fecha de cobro los meses pagados y apunta el pago (sin tocar el periodo de
   * la cuota). Un extra suspendido o cancelado que queda al día se reactiva o
   * se quita. Si el extra cambió entretanto (lo cobró otra persona, se quitó),
   * el pago se registra igual (el dinero ya está cobrado) y se avisa.
   */
  private async recordAddonPayment(orderRow: OrderRow): Promise<boolean> {
    const order = orderRow.order;
    const name = orderRow.addonName ?? 'Extra';
    const description = addonPaymentDescription(name);
    const due = orderRow.addonDueAt!;
    const next = addMonthsUtc(due, Math.max(1, orderRow.months));
    try {
      const linked = await this.admin.platformRedsysOrder.findUnique({
        where: { order },
        select: { paymentId: true },
      });
      if (linked?.paymentId) return true;
      // ¿Ya se registró (el pago se creó pero no se enlazó a la orden)?
      const already = await this.admin.tenantSubscriptionPayment.findFirst({
        where: {
          tenantId: orderRow.tenantId,
          provider: 'redsys',
          description,
          amount: orderRow.amountCents / 100,
          createdAt: { gte: orderRow.createdAt ?? new Date(0) },
        },
        select: { id: true },
      });
      if (already) {
        await this.admin.platformRedsysOrder.update({
          where: { order },
          data: { paymentId: already.id, registerError: null },
        });
        return true;
      }
      let claimed = false;
      if (orderRow.tenantAddonId) {
        const res = await this.admin.tenantSubscriptionAddon.updateMany({
          where: { id: orderRow.tenantAddonId, nextChargeAt: due },
          data: { nextChargeAt: next },
        });
        claimed = res.count === 1;
        if (!claimed) {
          // Un reintento del registro: el extra ya se adelantó la otra vez.
          const row = await this.admin.tenantSubscriptionAddon.findUnique({
            where: { id: orderRow.tenantAddonId },
            select: { nextChargeAt: true },
          });
          claimed = row?.nextChargeAt?.getTime() === next.getTime();
        }
      }
      const payment = await this.billing.recordManualPayment({
        tenantId: orderRow.tenantId,
        provider: 'redsys',
        amount: orderRow.amountCents / 100,
        currency: 'EUR',
        durationMonths: Math.max(1, orderRow.months),
        extendsPeriod: false,
        description,
        period: { start: due, end: next },
        dedupe: false,
      });
      await this.admin.platformRedsysOrder.update({
        where: { order },
        data: { paymentId: payment.id, registerError: null },
      });
      if (claimed && orderRow.tenantAddonId) {
        await this.addons.settleFrozenAddon(orderRow.tenantAddonId).catch(() => null);
      } else {
        await this.notifyReview(
          orderRow,
          `Se ha pagado con tarjeta el extra «${name}», pero entretanto ya se había cobrado o quitado. El pago queda registrado: revisa si hay que devolverlo o adelantar su próximo cobro.`,
        );
      }
      return true;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[redsys-platform] pedido ${order} (extra) cobrado sin registrar: ${reason}`,
      );
      await this.admin.platformRedsysOrder
        .update({ where: { order }, data: { registerError: reason.slice(0, 500) } })
        .catch(() => undefined);
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_redsys.payment_unapplied',
            title: 'Pago de un extra por Redsys sin registrar',
            body: `Se cobraron ${(orderRow.amountCents / 100).toFixed(2)} € del extra «${name}» (pedido ${order}) pero no se pudo registrar: ${reason}. Se reintentará el registro (no el cobro).`,
            link: `/admin/tenants/${orderRow.tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
      return false;
    }
  }

  /** Extras pagados con la cuota sin pasar al cobro automático: su cobro aparte se adelanta. */
  private async advanceAddonsIfManual(tenantId: string, from: Date, to: Date): Promise<void> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingMode: true },
    });
    if (!sub || sub.billingMode === 'redsys') return;
    // Solo los meses pagados ahora: lo atrasado de antes sigue debiéndose.
    await this.admin.tenantSubscriptionAddon.updateMany({
      where: {
        tenantId,
        billingMode: { not: 'stripe' },
        suspendedAt: null,
        addon: { isSystem: false },
        nextChargeAt: { gte: from, lt: to },
      },
      data: { nextChargeAt: to },
    });
  }

  /**
   * Pagar anula la baja: la pedida (`recordManualPayment` ya la borra) y la
   * programada por el super admin. En los dos casos se avisa al super admin.
   */
  private async afterPaymentCancellation(
    orderRow: OrderRow,
    subBefore: { cancelRequestedAt: Date | null } | null,
    tenantBefore: { name: string; cancelScheduledAt: Date | null; status: string } | null,
  ): Promise<void> {
    const tenantId = orderRow.tenantId;
    const scheduled = !!tenantBefore?.cancelScheduledAt && tenantBefore.status !== 'cancelled';
    const requested = !!subBefore?.cancelRequestedAt;
    if (!scheduled && !requested) return;
    if (scheduled) {
      const sub = await this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { currentPeriodEnd: true },
      });
      const now = new Date();
      const periodEnd = sub?.currentPeriodEnd ?? now;
      await this.admin.$transaction([
        this.admin.tenant.update({
          where: { id: tenantId },
          data: {
            cancelScheduledAt: null,
            cancelScheduledReason: null,
            cancelScheduledNote: null,
            cancelScheduledBy: null,
          },
        }),
        // Los extras a mano vuelven a cobrarse al acabar el periodo pagado.
        this.admin.tenantSubscriptionAddon.updateMany({
          where: { tenantId, billingMode: 'manual', suspendedAt: null, nextChargeAt: null },
          data: { nextChargeAt: periodEnd > now ? periodEnd : now },
        }),
      ]);
      await this.audit.write({
        tenantId,
        userId: null,
        action: 'saas_billing.cancel_scheduled_voided',
        entityType: 'Tenant',
        entityId: tenantId,
        changes: { byOrder: orderRow.order },
      });
    }
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_cancel.voided_by_payment',
          title: `${tenantBefore?.name ?? 'Un tenant'} ha pagado y sigue`,
          body: scheduled
            ? `Tenía la baja programada y ha pagado la suscripción con tarjeta (pedido ${orderRow.order}): la baja queda anulada.`
            : `Había pedido la baja y ha pagado la suscripción con tarjeta (pedido ${orderRow.order}): la baja queda anulada.`,
          link: `/admin/tenants/${tenantId}`,
        },
      })
      .catch(() => undefined);
  }

  /**
   * Guarda la tarjeta que devuelve Redsys y pasa la suscripción a cobro
   * automático (si se pagaba a mano). Nunca rompe la confirmación del pago.
   */
  private async saveCard(tenantId: string, params: Record<string, string>): Promise<void> {
    const card = savedCardFromNotification(params);
    if (!card) {
      this.logger.warn(`[redsys-platform] pago con «guardar tarjeta» sin referencia (${tenantId})`);
      // Sin la referencia no se ha guardado: el tenant cree que sí.
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_redsys.notification_review',
            title: 'Tarjeta sin guardar en el TPV',
            body: 'Un tenant pagó con «Guardar la tarjeta» pero el banco no devolvió la referencia: sigue pagando a mano. Comprueba que el pago por referencia está activo en el TPV.',
            link: `/admin/tenants/${tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
      return;
    }
    try {
      const data = {
        identifierEncrypted: this.crypto.encryptString(card.identifier, tenantId),
        cofTxnId: card.cofTxnId,
        last4: card.last4,
        brand: card.brand,
        expMonth: card.expMonth,
        expYear: card.expYear,
        lastError: null,
      };
      await this.admin.platformRedsysCard.upsert({
        where: { tenantId },
        create: { tenantId, ...data },
        update: data,
      });
      // Extras con meses sin cobrar: desde ahora van en el cargo de la cuota y
      // esa deuda dejaría de verse. Se avisa para cobrarla antes.
      const lapsedAddons = await this.admin.tenantSubscriptionAddon.count({
        where: {
          tenantId,
          billingMode: { not: 'stripe' },
          suspendedAt: null,
          nextChargeAt: { lt: new Date() },
          addon: { isSystem: false },
          tenant: { subscription: { billingMode: 'manual' } },
        },
      });
      const moved = await this.admin.tenantSubscription.updateMany({
        where: { tenantId, billingMode: 'manual' },
        // El cobro automático cobra siempre la cuota mensual.
        data: { billingMode: 'redsys', billingCycle: 'monthly' },
      });
      if (moved.count > 0) {
        await this.audit.write({
          tenantId,
          userId: null,
          action: 'saas_billing.redsys_auto_charge_enabled',
          entityType: 'TenantSubscription',
          changes: { last4: card.last4, brand: card.brand },
        });
      }
      if (moved.count > 0 && lapsedAddons > 0) {
        await this.admin.superAdminNotification
          .create({
            data: {
              type: 'saas_billing.addons_owed_before_card',
              title: 'Extras sin cobrar antes del cobro con tarjeta',
              body: `El tenant pasa al cobro automático con tarjeta con ${lapsedAddons} extra(s) con meses sin cobrar. Desde ahora van con la cuota: cobra lo atrasado a mano.`,
              link: `/admin/tenants/${tenantId}?tab=payments`,
            },
          })
          .catch(() => undefined);
      }
    } catch (err) {
      this.logger.warn(
        `[redsys-platform] no se pudo guardar la tarjeta de ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** El tenant deja de pagar con la tarjeta guardada: vuelve al pago a mano. */
  async disableAutoCharge(
    tenantId: string,
    meta: { userId?: string | null; ipAddress?: string | null; userAgent?: string | null } = {},
  ): Promise<void> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingMode: true, currentPeriodEnd: true },
    });
    // Los extras iban en el cargo de la cuota: pasan a cobrarse aparte desde el
    // fin del periodo pagado (antes salían como deuda de hace meses y la tarea
    // de impagos los suspendía).
    const addonsFrom =
      sub && sub.currentPeriodEnd.getTime() > Date.now() ? sub.currentPeriodEnd : new Date();
    await this.admin.$transaction([
      this.admin.platformRedsysCard.deleteMany({ where: { tenantId } }),
      this.admin.tenantSubscription.updateMany({
        where: { tenantId, billingMode: 'redsys' },
        data: { billingMode: 'manual' },
      }),
      ...(sub?.billingMode === 'redsys'
        ? [
            this.admin.tenantSubscriptionAddon.updateMany({
              where: {
                tenantId,
                billingMode: { not: 'stripe' },
                suspendedAt: null,
                addon: { isSystem: false },
              },
              data: { nextChargeAt: addonsFrom },
            }),
          ]
        : []),
    ]);
    await this.audit.write({
      tenantId,
      userId: meta.userId ?? null,
      action: 'saas_billing.redsys_auto_charge_disabled',
      entityType: 'TenantSubscription',
      changes: { previousMode: sub?.billingMode ?? null },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  // --------------------------- cobro automático ---------------------------

  /**
   * Intentos automáticos que cuentan para el cobro que toca (los del periodo
   * desde el último cobro registrado), del más reciente al más antiguo.
   */
  private async periodAttempts(
    tenantId: string,
    currentPeriodEnd: Date,
  ): Promise<{ order: string; status: string; createdAt: Date }[]> {
    const orders = await this.admin.platformRedsysOrder.findMany({
      where: {
        tenantId,
        kind: 'auto',
        createdAt: { gte: new Date(currentPeriodEnd.getTime() - DAY_MS) },
      },
      orderBy: [{ createdAt: 'desc' }, { order: 'asc' }],
      select: { order: true, status: true, createdAt: true, paymentId: true },
    });
    return currentRedsysAttempts(orders);
  }

  /**
   * Cobra con la tarjeta guardada las suscripciones en modo `redsys` cuyo
   * periodo ha vencido. Hasta 3 intentos rechazados por cuota, separados 2
   * días. Nunca vuelve a cobrar un periodo con un cobro sin respuesta o ya
   * cobrado (aunque falte registrarlo): eso lo resuelven el aviso de Redsys, el
   * reintento del registro o el super admin.
   */
  async runAutoCharges(
    now = new Date(),
  ): Promise<{ charged: number; failed: number; errors: number }> {
    const cfg = await this.resolved();
    if (!cfg?.enabled || !cfg.cardOnFileEnabled) {
      await this.warnAutoChargePaused(cfg);
      return { charged: 0, failed: 0, errors: 0 };
    }
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        billingMode: 'redsys',
        status: { in: ['active', 'past_due'] },
        currentPeriodEnd: { lte: now },
        plan: { priceMonthly: { gt: 0 } },
        tenant: {
          deletedAt: null,
          billingExempt: false,
          status: { not: 'cancelled' },
          // Con la baja programada no se le cobra (la baja ya lo saca del cobro automático).
          cancelScheduledAt: null,
          platformRedsysCard: { isNot: null },
        },
      },
      orderBy: { tenantId: 'asc' },
      select: { tenantId: true, currentPeriodEnd: true },
    });
    // Con una promesa de pago vigente no se intenta (lo pagará como dijo).
    const paused = await this.promises.pausedTenantIds(
      subs.map((s) => s.tenantId),
      now,
    );
    let charged = 0;
    let failed = 0;
    const errors: { tenantId: string; reason: string }[] = [];
    for (const sub of subs) {
      if (paused.has(sub.tenantId)) continue;
      // Un fallo con un tenant no corta el cobro de los demás.
      try {
        const attempts = await this.periodAttempts(sub.tenantId, sub.currentPeriodEnd);
        if (attempts.some((a) => a.status === 'charging' || a.status === 'paid_unregistered'))
          continue;
        if (attempts.filter((a) => a.status === 'failed').length >= AUTO_CHARGE_MAX_ATTEMPTS)
          continue;
        const last = attempts[0];
        if (last && now.getTime() < autoChargeRetryFrom(last.createdAt).getTime()) continue;
        const result = await this.chargeSavedCard(sub.tenantId, cfg);
        if (result === 'paid') charged++;
        if (result === 'failed') failed++;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.logger.error(`[redsys-platform] cobro automático de ${sub.tenantId}: ${reason}`);
        errors.push({ tenantId: sub.tenantId, reason });
      }
    }
    if (errors.length > 0) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_redsys.auto_charge_errors',
            title: `El cobro automático con tarjeta falló con ${errors.length} tenant(s)`,
            body: `No se pudo intentar el cobro de ${errors.length} tenant(s) por un error (no del banco): ${errors
              .slice(0, 3)
              .map((e) => e.reason)
              .join(' · ')
              .slice(0, 300)}. Mañana se vuelve a intentar.`,
            link:
              errors.length === 1
                ? `/admin/tenants/${errors[0]!.tenantId}?tab=payments`
                : '/admin/receivables',
          },
        })
        .catch(() => undefined);
    }
    return { charged, failed, errors: errors.length };
  }

  /**
   * Con el TPV o el pago por referencia apagados no se cobra a nadie: un aviso
   * al día al super admin mientras queden tenants en cobro automático.
   */
  private async warnAutoChargePaused(cfg: ResolvedSettings | null): Promise<void> {
    const count = await this.autoChargeTenantCount();
    if (count === 0) return;
    if (!(await claimAlert(this.admin, 'platform_redsys_paused', 'all', 20 * 60))) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_redsys.auto_charge_paused',
          title: `${count} tenant(s) en cobro automático con el TPV ${cfg?.enabled ? 'sin pago por referencia' : 'apagado'}`,
          body: `Hoy no se les ha cobrado: se cobran solos con su tarjeta guardada y el ${cfg?.enabled ? 'pago por referencia' : 'TPV'} está apagado (o la clave no es válida). Vuelve a activarlo o pásalos a pago a mano.`,
          link: '/admin/platform-redsys',
        },
      })
      .catch(() => undefined);
  }

  /** Un cobro con la tarjeta guardada (operación sin el cliente, MIT). */
  async chargeSavedCard(
    tenantId: string,
    cfg: ResolvedSettings,
  ): Promise<'paid' | 'failed' | 'unknown'> {
    const card = await this.admin.platformRedsysCard.findUnique({ where: { tenantId } });
    if (!card) return 'failed';
    const due = await this.dueFor(tenantId);
    const charge = due ? chargeForPeriods(due, 1) : null;
    if (!charge || charge.gross <= 0) return 'failed';
    const amountCents = toCents(charge.total);
    const coupon =
      due?.coupon && charge.discount > 0
        ? {
            couponId: due.coupon.couponId,
            couponDiscountCents: toCents(charge.discount),
            couponPeriods: charge.couponPeriods,
          }
        : { couponId: null, couponDiscountCents: null, couponPeriods: null };
    // Cupón del 100 %: el periodo avanza y el cupón cuenta, sin cargo de 0 €.
    if (amountCents <= 0) {
      await this.registerWithoutCharge(tenantId, 1, coupon, 'auto');
      return 'paid';
    }
    const identifier = this.crypto.decryptString(card.identifierEncrypted, tenantId);
    const order = generateRedsysOrder();
    // Orden registrada ANTES de cobrar: si se pierde la respuesta, el aviso de
    // Redsys la aplica; si llega la respuesta, el aviso posterior no hace nada.
    const orderRow = await this.admin.platformRedsysOrder.create({
      data: {
        order,
        tenantId,
        amountCents,
        status: 'charging',
        kind: 'auto',
        payMethod: 'card',
        ...(coupon.couponId ? coupon : {}),
      },
    });

    let approved: boolean | null;
    let dsResponse = '';
    let mismatch: string | undefined;
    if (this.stub) {
      approved = identifier.startsWith('stub-noresponse')
        ? null
        : !identifier.startsWith('stub-decline');
      dsResponse = approved ? '0000' : '0190';
    } else {
      const res = await this.callRest(cfg, {
        DS_MERCHANT_AMOUNT: String(amountCents),
        DS_MERCHANT_ORDER: order,
        DS_MERCHANT_MERCHANTCODE: cfg.merchantCode,
        DS_MERCHANT_CURRENCY: '978',
        DS_MERCHANT_TRANSACTIONTYPE: '0',
        DS_MERCHANT_TERMINAL: cfg.terminal,
        DS_MERCHANT_IDENTIFIER: identifier,
        DS_MERCHANT_DIRECTPAYMENT: 'true',
        DS_MERCHANT_EXCEP_SCA: 'MIT',
        DS_MERCHANT_COF_INI: 'N',
        DS_MERCHANT_COF_TYPE: 'R',
        ...(card.cofTxnId ? { DS_MERCHANT_COF_TXNID: card.cofTxnId } : {}),
        DS_MERCHANT_PRODUCTDESCRIPTION: 'Suscripción TrasterOS',
        DS_MERCHANT_MERCHANTURL: `${this.config.get('API_BASE_URL', { infer: true })}/webhooks/redsys/platform`,
      });
      approved = res.approved;
      dsResponse = res.dsResponse;
      mismatch = res.mismatch;
    }
    if (approved === null) {
      // Cobrado algo distinto de lo pedido: se avisa ya (el pedido sigue
      // `charging`, así que no se vuelve a cobrar).
      if (mismatch) {
        await this.notifyReview(
          orderRow,
          `El banco contestó al cobro con tarjeta guardada con datos que no cuadran con lo que se pidió (${mismatch}). No se ha registrado: compruébalo en el panel del banco y resuélvelo en «Hoy».`,
        );
      }
      return 'unknown';
    }

    const { count } = await this.admin.platformRedsysOrder.updateMany({
      where: { order, status: 'charging' },
      data: {
        status: approved ? 'paid' : 'failed',
        dsResponse,
        ...(approved ? { paidAt: new Date() } : {}),
      },
    });
    // El aviso de Redsys llegó antes y ya lo aplicó.
    if (count === 0) return approved ? 'paid' : 'failed';
    if (approved) {
      await this.recordPayment(orderRow);
      return 'paid';
    }
    await this.autoChargeFailed(tenantId, `Denegada por el banco (${dsResponse || 'sin código'})`, {
      notifyTenant: true,
      amountCents,
    });
    return 'failed';
  }

  /**
   * Anota el rechazo; al primero de la cuota avisa al tenant (si es un rechazo
   * del banco) y al último, al super admin.
   */
  private async autoChargeFailed(
    tenantId: string,
    reason: string,
    opts: { notifyTenant?: boolean; amountCents?: number } = {},
  ): Promise<void> {
    await this.admin.platformRedsysCard.updateMany({
      where: { tenantId },
      data: { lastError: reason },
    });
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { currentPeriodEnd: true },
    });
    if (!sub) return;
    const attempts = await this.periodAttempts(tenantId, sub.currentPeriodEnd);
    const failures = attempts.filter((a) => a.status === 'failed').length;
    if (failures === 1 && opts.notifyTenant) {
      // Al tenant, una vez por cuota: el motivo y cuándo se reintenta.
      await this.cardNotices
        .notifyChargeFailed({
          tenantId,
          periodEnd: sub.currentPeriodEnd,
          reason,
          amount: (opts.amountCents ?? 0) / 100,
          retryFrom:
            AUTO_CHARGE_MAX_ATTEMPTS > 1 && attempts[0]
              ? autoChargeRetryFrom(attempts[0].createdAt)
              : null,
          attemptsLeft: AUTO_CHARGE_MAX_ATTEMPTS - failures,
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `[redsys-platform] aviso de rechazo a ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }
    if (failures < AUTO_CHARGE_MAX_ATTEMPTS) return;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_redsys.auto_charge_failed',
          title: `No se pudo cobrar la suscripción de ${tenant?.name ?? 'un tenant'}`,
          body: `Tres intentos con la tarjeta guardada sin cobrar (${readableCardError(reason) ?? reason}). Queda en impago hasta que pague o cambie la tarjeta.`,
          link: `/admin/tenants/${tenantId}?tab=payments`,
        },
      })
      .catch(() => undefined);
  }

  // ------------------------ cobros sin respuesta ------------------------

  /**
   * Cobros automáticos que llevan 48 h sin respuesta del banco: un aviso al
   * super admin por cada uno (campana, móvil y «Hoy»). Nunca se reintentan
   * solos; los resuelve él («Se cobró» / «No se cobró»).
   */
  async notifyUnanswered(now = new Date()): Promise<number> {
    let sent = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'cobros con tarjeta sin respuesta',
        maxMs: 20 * 60_000,
        page: (after, take) =>
          this.admin.platformRedsysOrder.findMany({
            where: {
              ...(after ? { order: { gt: after } } : {}),
              status: 'charging',
              unansweredNotifiedAt: null,
              createdAt: { lte: new Date(now.getTime() - REDSYS_UNANSWERED_AFTER_MS) },
            },
            include: { tenant: { select: { name: true } } },
            orderBy: { order: 'asc' },
            take,
          }),
        key: (o) => o.order,
      },
      async (row) => {
        // Una vez por orden (aunque corran dos réplicas).
        const claimed = await this.admin.platformRedsysOrder.updateMany({
          where: { order: row.order, status: 'charging', unansweredNotifiedAt: null },
          data: { unansweredNotifiedAt: now },
        });
        if (claimed.count === 0) return;
        await this.admin.superAdminNotification
          .create({
            data: {
              type: 'platform_redsys.charge_unanswered',
              title: `Cobro con tarjeta sin respuesta: ${row.tenant.name}`,
              body: `El cobro automático de ${(row.amountCents / 100).toFixed(2)} € (pedido ${row.order}) lleva 48 h sin respuesta del banco. Compruébalo en el panel del banco y márcalo en «Hoy» como «Se cobró» o «No se cobró». No se vuelve a cobrar hasta entonces.`,
              link: '/admin/today',
            },
          })
          .catch(() => undefined);
        sent++;
      },
    );
    return sent;
  }

  /**
   * El super admin resuelve un cobro automático sin respuesta: «Se cobró»
   * registra el pago con su orden; «No se cobró» la marca fallida (cuenta como
   * un intento) y queda lista para el reintento.
   */
  async resolveCharge(
    order: string,
    charged: boolean,
    meta: { superAdminId: string; ipAddress?: string | null; userAgent?: string | null },
  ): Promise<{ order: string; status: string; paymentId: string | null }> {
    const row = await this.admin.platformRedsysOrder.findUnique({ where: { order } });
    if (!row) {
      throw new NotFoundException({ code: 'order_not_found', message: 'Pedido no encontrado' });
    }
    const now = new Date();
    const { count } = await this.admin.platformRedsysOrder.updateMany({
      where: { order, status: 'charging' },
      data: charged
        ? {
            status: 'paid',
            paidAt: now,
            dsResponse: 'manual',
            resolvedAt: now,
            resolvedBy: meta.superAdminId,
          }
        : {
            status: 'failed',
            dsResponse: 'sin respuesta',
            resolvedAt: now,
            resolvedBy: meta.superAdminId,
          },
    });
    if (count === 0) {
      throw new ConflictException({
        code: 'order_not_charging',
        message:
          'Ese cobro ya no está pendiente de respuesta (el banco ya avisó o ya se resolvió).',
      });
    }
    if (charged) {
      await this.recordPayment(row);
    } else {
      await this.autoChargeFailed(row.tenantId, 'El banco no respondió y se marcó como no cobrado');
    }
    await this.superAdminAudit.record({
      superAdminId: meta.superAdminId,
      action: charged
        ? 'admin.platform_redsys.charge_resolved_paid'
        : 'admin.platform_redsys.charge_resolved_failed',
      targetType: 'platform_redsys_order',
      targetTenantId: row.tenantId,
      changes: { order, amount: row.amountCents / 100 },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    // Se quita su aviso de «Hoy» (la campana se queda como historial).
    const after = await this.admin.platformRedsysOrder.findUniqueOrThrow({ where: { order } });
    return { order, status: after.status, paymentId: after.paymentId };
  }

  /**
   * Órdenes cobradas cuyo pago no se pudo registrar: se reintenta el registro
   * (nunca el cargo). Las de un tenant dado de baja no (se devuelven a mano).
   */
  async retryUnregistered(now = new Date()): Promise<number> {
    // Una réplica cada vez (dos a la vez podrían registrar el mismo pago).
    if (!(await claimAlert(this.admin, 'platform_redsys_retry_register', 'all', 30))) return 0;
    let done = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'cobros sin registrar',
        maxMs: 20 * 60_000,
        page: (after, take) =>
          this.admin.platformRedsysOrder.findMany({
            where: {
              ...(after ? { order: { gt: after } } : {}),
              status: 'paid',
              paymentId: null,
              paidAt: { lte: new Date(now.getTime() - REGISTER_RETRY_AFTER_MS) },
              OR: [{ registerError: null }, { registerError: { not: 'tenant_cancelled' } }],
              tenant: { deletedAt: null, status: { not: 'cancelled' } },
            },
            orderBy: { order: 'asc' },
            take,
          }),
        key: (o) => o.order,
      },
      async (row) => {
        if (await this.recordPayment(row)) done++;
      },
    );
    return done;
  }

  /** Un aviso del TPV que no cuadra: una vez por orden al super admin. */
  private async notifyReview(
    orderRow: { order: string; tenantId: string; amountCents: number },
    body: string,
  ): Promise<void> {
    const claimed = await this.admin.platformRedsysOrder.updateMany({
      where: { order: orderRow.order, reviewNotifiedAt: null },
      data: { reviewNotifiedAt: new Date() },
    });
    if (claimed.count === 0) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_redsys.notification_review',
          title: `Revisa el pedido ${orderRow.order} del TPV`,
          body: `${body} Importe del pedido: ${(orderRow.amountCents / 100).toFixed(2)} €.`,
          link: `/admin/tenants/${orderRow.tenantId}?tab=payments`,
        },
      })
      .catch(() => undefined);
  }

  /** Petición a la API REST de Redsys; `approved` null = sin respuesta fiable. */
  private async callRest(
    cfg: ResolvedSettings,
    params: Record<string, string>,
  ): Promise<{ approved: boolean | null; dsResponse: string; mismatch?: string }> {
    const order = params.DS_MERCHANT_ORDER ?? '';
    const merchantParameters = encodeMerchantParameters(params);
    let json: Record<string, string>;
    try {
      const res = await fetch(REDSYS_REST_ENDPOINTS[cfg.environment], {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          Ds_SignatureVersion: REDSYS_SIGNATURE_VERSION,
          Ds_MerchantParameters: merchantParameters,
          Ds_Signature: signRequest(merchantParameters, order, cfg.secretKey),
        }),
        signal: AbortSignal.timeout(REST_TIMEOUT_MS),
      });
      json = (await res.json()) as Record<string, string>;
    } catch (err) {
      this.logger.warn(
        `[redsys-platform] cobro ${order} sin respuesta: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { approved: null, dsResponse: '' };
    }
    const read = readRedsysRestResponse({
      body: json,
      amountCents: Number(params.DS_MERCHANT_AMOUNT),
      cfg,
    });
    switch (read.outcome) {
      case 'error_code':
        return { approved: false, dsResponse: read.code };
      case 'approved':
      case 'denied':
        return { approved: read.outcome === 'approved', dsResponse: read.dsResponse };
      // Cobrado algo distinto de lo pedido: no se da por bueno (lo revisa el
      // super admin, con el aviso del banco o al quedarse sin resolver).
      case 'mismatch':
        this.logger.error(
          `[redsys-platform] cobro ${order}: la respuesta no cuadra (${read.mismatch})`,
        );
        return { approved: null, dsResponse: read.dsResponse, mismatch: read.mismatch };
      case 'unknown':
        // Sin una respuesta que se pueda leer no se sabe si el banco cobró: el
        // pedido queda `charging`, igual que sin respuesta.
        if (read.reason === 'unreadable' || read.reason === 'empty') {
          this.logger.error(`[redsys-platform] respuesta ilegible del cobro ${order}`);
        }
        return { approved: null, dsResponse: read.reason === 'no_code' ? read.dsResponse : '' };
    }
  }

  /**
   * Cuota de un mes con la definición única de la deuda (con IVA si los precios
   * son +IVA, el cupón vigente y lo que va en el mismo cargo). Con el cobro
   * automático (modo `redsys`) lleva los extras que no van por Stripe, como la
   * remesa SEPA; pagando a mano, el plan y los trasteros de más (cada extra
   * tiene su propio cobro). Los trasteros de más se cuentan antes.
   */
  private async dueFor(
    tenantId: string,
    opts: { asBillingMode?: string; syncUnits?: boolean } = {},
  ): Promise<SubscriptionDue | null> {
    if (opts.syncUnits !== false) await this.addons.syncChargeLines(tenantId);
    return subscriptionDueOf(this.admin, tenantId, new Date(), {
      forceMonthly: true,
      ...(opts.asBillingMode ? { asBillingMode: opts.asBillingMode } : {}),
    });
  }
}

/** Caducidad de la tarjeta guardada para la pantalla del tenant (aviso 30 días antes). */
function cardExpiryOf(
  expMonth: number | null,
  expYear: number | null,
): { expiresOn: string | null; expiry: 'ok' | 'soon' | 'expired' | null } {
  const exp = redsysCardExpiry(expMonth, expYear, madridDayKey(new Date()));
  return { expiresOn: exp?.expiresOn ?? null, expiry: exp?.state ?? null };
}
