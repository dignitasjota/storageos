import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { linkSecrets } from '../../../common/crypto/link-keys';
import { browserPurchase } from '../../../common/ga4-purchase';
import { literalContains } from '../../../common/insensitive-match';
import { toCents } from '../../../common/money';
import { wildcardSubdomainsActive } from '../../../common/platform-subdomains';
import { assertNotRecovering } from '../../../common/recovery/recovery-mode';
import {
  PAYABLE_INVOICE_WHERE,
  assertNotInSepaRemittance,
  assertNoUnappliedDebit,
} from '../../../common/sepa-remittance-guard';
import { tenantWebOrigin } from '../../../common/tenant-web-origin';
import { DOMAIN_EVENTS, type StaffNoticePayload } from '../../automations/domain-events';
import { InvoicesService } from '../../billing/invoices.service';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { PaymentMethodsService } from '../payment-methods.service';
import { PaymentsService } from '../payments.service';

import { savedCardFromNotification } from './redsys-charge.service';
import { decideRedsysNotice } from './redsys-decision';
import { RedsysOrdersService } from './redsys-orders.service';
import { RedsysSettingsService } from './redsys-settings.service';
import {
  decodeMerchantParameters,
  encodeMerchantParameters,
  generateRedsysOrder,
  REDSYS_ENDPOINTS,
  REDSYS_SIGNATURE_VERSION,
  signRequest,
  verifyNotification,
} from './redsys-signature';

import type { Env } from '../../../config/env.schema';
import type { RedsysPayMethod, RedsysRedirectDto } from '@storageos/shared';

@Injectable()
export class RedsysService {
  private readonly logger = new Logger(RedsysService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly prisma: PrismaService,
    private readonly settings: RedsysSettingsService,
    private readonly invoices: InvoicesService,
    private readonly config: ConfigService<Env, true>,
    private readonly paymentMethods: PaymentMethodsService,
    private readonly payments: PaymentsService,
    private readonly orders: RedsysOrdersService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Construye el formulario firmado para redirigir el pago de una factura a
   * Redsys. Si se pasa `expectedCustomerId` (portal del inquilino), valida que
   * la factura sea suya.
   */
  async createRedirect(
    tenantId: string,
    invoiceId: string,
    opts?: {
      expectedCustomerId?: string;
      payMethod?: RedsysPayMethod;
      saveCard?: boolean;
      /** Otras facturas del mismo inquilino que se pagan en la misma orden. */
      extraInvoiceIds?: string[];
      /** Paga solo esta parte (la cuota de un plan de pago), sin su fianza. */
      amountCents?: number;
      /**
       * Dónde vuelve el TPV. `web` (por defecto): la web del negocio, en el
       * origen que diga `returnOrigin` si es suyo. `staff`: el cobro lo lanza el
       * equipo desde el panel y vuelve a la factura, en la plataforma.
       */
      returnTo?: 'web' | 'staff';
      returnOrigin?: string | null;
      /** Idioma de la página de vuelta. */
      locale?: 'es' | 'en';
    },
  ): Promise<RedsysRedirectDto> {
    assertNotRecovering();
    const expectedCustomerId = opts?.expectedCustomerId;
    const payMethod = opts?.payMethod;
    const cfg = await this.settings.getResolved(tenantId);
    if (!cfg || !cfg.enabled) {
      throw new BadRequestException({
        code: 'redsys_not_enabled',
        message: 'La pasarela Redsys no está activa',
      });
    }
    if (payMethod === 'bizum' && !cfg.bizumEnabled) {
      throw new BadRequestException({
        code: 'bizum_not_enabled',
        message: 'El pago con Bizum no está activo para este negocio',
      });
    }
    const invoice = await this.admin.invoice.findFirst({
      where: { id: invoiceId, tenantId, deletedAt: null },
    });
    if (!invoice || (expectedCustomerId && invoice.customerId !== expectedCustomerId)) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    // Primera factura de una reserva online: borrador que se emite al cobrarse.
    const pendingDraft = invoice.status === 'draft' && invoice.issueOnPayment;
    if (invoice.status !== 'issued' && invoice.status !== 'overdue' && !pendingDraft) {
      throw new BadRequestException({
        code: 'invoice_not_payable',
        message: 'La factura no está en estado pagable',
      });
    }
    // Se emitirá al confirmarse el pago: si no se pudiera, el dinero quedaría
    // cobrado sin factura. Se comprueba antes de mandar al TPV.
    if (pendingDraft) await this.invoices.assertCanIssue(tenantId, invoiceId);
    // No iniciar Redsys si ya hay un cobro en vuelo (p. ej. un adeudo SEPA
    // `processing`) sobre la misma factura → evita el doble cobro.
    const inFlight = await this.admin.payment.count({
      where: { invoiceId, tenantId, status: { in: ['processing', 'pending'] } },
    });
    if (inFlight > 0) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message: 'Ya hay un pago en curso para esta factura. Espera a que se confirme.',
      });
    }
    // Un pago de Redsys ya aprobado que aún se está aplicando: no se paga otra vez.
    const requestedIds = [invoiceId, ...(opts?.extraInvoiceIds ?? [])];
    const applying = await this.admin.redsysOrder.count({
      where: {
        tenantId,
        status: 'applying',
        OR: [{ invoiceId: { in: requestedIds } }, { extraInvoiceIds: { hasSome: requestedIds } }],
      },
    });
    if (applying > 0) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message: 'Hemos recibido un pago y se está registrando. Espera unos minutos.',
      });
    }
    // En una remesa SEPA sin confirmar (el banco la cobrará) o ya cobrada sin aplicar.
    await assertNotInSepaRemittance(this.admin, invoiceId);
    await assertNoUnappliedDebit(this.admin, invoiceId);
    // Céntimos enteros ANTES de restar: restar decimales y redondear después
    // arrastra el drift de coma flotante al importe enviado a Redsys.
    // Con su justificante de fianza (reserva online): un solo pago por el total.
    const bundled = await this.admin.invoice.findMany({
      where: {
        tenantId,
        bundledWithInvoiceId: invoiceId,
        kind: 'deposit_receipt',
        ...PAYABLE_INVOICE_WHERE,
        deletedAt: null,
      },
      select: { total: true, amountPaid: true },
    });
    let amountCents =
      toCents(invoice.total) -
      toCents(invoice.amountPaid) +
      bundled.reduce((sum, r) => sum + Math.max(0, toCents(r.total) - toCents(r.amountPaid)), 0);
    if (opts?.amountCents !== undefined) {
      const pendingCents = toCents(invoice.total) - toCents(invoice.amountPaid);
      if (opts.amountCents <= 0 || opts.amountCents > pendingCents) {
        throw new BadRequestException({ code: 'invalid_amount', message: 'Importe no válido' });
      }
      amountCents = opts.amountCents;
    }
    // «Pagar todo»: el resto de facturas (y sus fianzas) en el mismo cobro.
    const extraIds = [...new Set(opts?.extraInvoiceIds ?? [])].filter((id) => id !== invoiceId);
    const extraNumbers: string[] = [];
    if (extraIds.length > 0) {
      if (!invoice.customerId) {
        throw new BadRequestException({
          code: 'invoice_not_payable',
          message: 'Solo se pueden juntar facturas de un mismo inquilino',
        });
      }
      const extras = await this.admin.invoice.findMany({
        where: { id: { in: extraIds }, tenantId, customerId: invoice.customerId, deletedAt: null },
      });
      if (extras.length !== extraIds.length) {
        throw new NotFoundException({
          code: 'invoice_not_found',
          message: 'Factura no encontrada',
        });
      }
      for (const x of extras) {
        const xPendingDraft = x.status === 'draft' && x.issueOnPayment;
        if (xPendingDraft) await this.invoices.assertCanIssue(tenantId, x.id);
        if (x.status !== 'issued' && x.status !== 'overdue' && !xPendingDraft) {
          throw new BadRequestException({
            code: 'invoice_not_payable',
            message: `La factura ${x.invoiceNumber} no está pendiente`,
          });
        }
        const live = await this.admin.payment.count({
          where: { invoiceId: x.id, tenantId, status: { in: ['processing', 'pending'] } },
        });
        if (live > 0) {
          throw new ConflictException({
            code: 'payment_in_progress',
            message: `Ya hay un pago en curso para la factura ${x.invoiceNumber}`,
          });
        }
        await assertNotInSepaRemittance(this.admin, x.id);
        await assertNoUnappliedDebit(this.admin, x.id);
        const xBundled = await this.admin.invoice.findMany({
          where: {
            tenantId,
            bundledWithInvoiceId: x.id,
            kind: 'deposit_receipt',
            ...PAYABLE_INVOICE_WHERE,
            deletedAt: null,
          },
          select: { total: true, amountPaid: true },
        });
        amountCents +=
          Math.max(0, toCents(x.total) - toCents(x.amountPaid)) +
          xBundled.reduce(
            (sum, r) => sum + Math.max(0, toCents(r.total) - toCents(r.amountPaid)),
            0,
          );
        if (x.invoiceNumber && !xPendingDraft) extraNumbers.push(x.invoiceNumber);
      }
    }
    if (amountCents <= 0) {
      throw new BadRequestException({
        code: 'nothing_to_pay',
        message: 'No hay importe pendiente',
      });
    }

    // Pago por referencia: guardar la tarjeta (solo con tarjeta, si el banco lo
    // tiene activo y la factura es de un inquilino).
    const saveCard =
      !!opts?.saveCard && cfg.cardOnFileEnabled && payMethod !== 'bizum' && !!invoice.customerId;

    // Una orden Redsys `pending` NO crea fila en `payments` hasta que el
    // webhook la confirma (a diferencia de Stripe/GoCardless, que reservan un
    // `payment` `processing` antes de cobrar) → sin este candado, el check de
    // arriba no ve nada y dos requests casi simultáneos (doble clic, dos
    // pestañas) generarían dos órdenes `pending` distintas para la misma
    // factura; si el cliente llegara a pagar ambas, la segunda confirmación
    // se perdería silenciosamente (ver `handleNotification`). El advisory
    // lock serializa los intentos concurrentes; dentro de él, si YA hay una
    // orden `pending` para esta factura se REUTILIZA (mismo `order`, misma
    // firma recalculada) en vez de crear otra — el índice único parcial
    // `redsys_orders_one_pending_per_invoice` es el backstop a nivel BD por
    // si algún otro camino se saltara este lock.
    const orderRow = await this.prisma.withTenant(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text), hashtext(${invoiceId}::text))`;
      const existing = await tx.redsysOrder.findFirst({
        where: { tenantId, invoiceId, status: 'pending' },
        orderBy: { createdAt: 'desc' },
      });
      const sameExtras =
        !!existing && [...existing.extraInvoiceIds].sort().join() === [...extraIds].sort().join();
      const orderPayMethod = payMethod ?? null;
      if (existing && existing.amountCents === amountCents && sameExtras) {
        if (existing.saveCard === saveCard && existing.payMethod === orderPayMethod)
          return existing;
        return tx.redsysOrder.update({
          where: { order: existing.order },
          data: { saveCard, payMethod: orderPayMethod },
        });
      }
      // Lo pendiente cambió (cobro parcial entre medias): la orden anterior se
      // sustituye por otra con el importe actual. Si aun así llega su pago,
      // la notificación lo aplica igualmente (estado `replaced`).
      if (existing) {
        await tx.redsysOrder.update({
          where: { order: existing.order },
          data: { status: 'replaced' },
        });
      }
      return tx.redsysOrder.create({
        data: {
          order: generateRedsysOrder(),
          tenantId,
          invoiceId,
          amountCents,
          status: 'pending',
          saveCard,
          extraInvoiceIds: extraIds,
          payMethod: orderPayMethod,
        },
      });
    }, tenantId);
    const order = orderRow.order;

    const tenantRow = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        subdomainReadyAt: true,
      },
    });
    const tenantSlug = tenantRow?.slug ?? '';
    const platformBase = this.config.get('WEB_BASE_URL', { infer: true });
    let urlOk: string;
    let urlKo: string;
    if (opts?.returnTo === 'staff') {
      // Cobro desde el panel: vuelve a la factura, sin medir nada.
      const invoicePage = `${platformBase.replace(/\/+$/, '')}/invoices/${invoiceId}`;
      urlOk = `${invoicePage}?redsys=ok`;
      urlKo = `${invoicePage}?redsys=ko`;
    } else {
      // La vuelta del pago, en la web del negocio y en el mismo origen desde el
      // que se pagó (dominio propio, subdominio o la plataforma): ahí está el
      // permiso de cookies del visitante, su sesión del área de clientes y su
      // Google Analytics mide el pago. Sin datos de la operación:
      // `m` = cómo se pagó (tarjeta o Bizum); `c` = `booking` si es el primer
      // pago de una contratación (lo único que cuenta como venta) o `invoice`;
      // `r` = identificador de un solo uso para no contar dos veces la misma
      // vuelta; `l` = idioma.
      const webBase = tenantRow
        ? tenantWebOrigin(
            platformBase,
            { ...tenantRow, wildcardSubdomains: await wildcardSubdomainsActive(this.admin) },
            opts?.returnOrigin,
          )
        : platformBase.replace(/\/+$/, '');
      const returnMethod = orderRow.saveCard ? 'card' : orderRow.payMethod;
      const params = new URLSearchParams({ t: tenantSlug });
      if (returnMethod === 'card' || returnMethod === 'bizum') params.set('m', returnMethod);
      params.set('c', pendingDraft ? 'booking' : 'invoice');
      params.set('r', randomBytes(8).toString('hex'));
      if (opts?.locale === 'en') params.set('l', 'en');
      urlOk = `${webBase}/pay/redsys/ok?${params.toString()}`;
      urlKo = `${webBase}/pay/redsys/ko?${params.toString()}`;
    }
    const apiBase = this.config.get('API_BASE_URL', { infer: true });
    const merchantParams: Record<string, string> = {
      // El importe SIEMPRE es el de `orderRow` (no el `amountCents` recién
      // calculado arriba): si se reutiliza una orden ya existente, el
      // formulario debe coincidir con lo que quedó grabado para ese `order`
      // — es lo que `handleNotification` usará para cobrar al confirmar.
      DS_MERCHANT_AMOUNT: String(orderRow.amountCents),
      DS_MERCHANT_ORDER: order,
      DS_MERCHANT_MERCHANTCODE: cfg.merchantCode,
      DS_MERCHANT_CURRENCY: '978',
      DS_MERCHANT_TRANSACTIONTYPE: '0',
      DS_MERCHANT_TERMINAL: cfg.terminal,
      DS_MERCHANT_MERCHANTURL: `${apiBase}/webhooks/redsys`,
      // Con el negocio en la dirección: la página de vuelta lleva su marca.
      DS_MERCHANT_URLOK: urlOk,
      DS_MERCHANT_URLKO: urlKo,
      // El borrador de una reserva aún no tiene número: «Primer pago».
      DS_MERCHANT_PRODUCTDESCRIPTION: (pendingDraft
        ? extraNumbers.length
          ? `Primer pago y facturas ${extraNumbers.join(', ')}`
          : 'Primer pago de la reserva'
        : extraNumbers.length
          ? `Facturas ${[invoice.invoiceNumber, ...extraNumbers].join(', ')}`
          : `Factura ${invoice.invoiceNumber}`
      ).slice(0, 125),
      // 'z' = Bizum, 'C' = tarjeta. Sin el campo, el TPV ofrece los métodos que
      // tenga configurados el comercio (retrocompatible con el flujo anterior).
      ...(payMethod ? { DS_MERCHANT_PAYMETHODS: payMethod === 'bizum' ? 'z' : 'C' } : {}),
      // Pago por referencia: Redsys guarda la tarjeta (credencial para cobros
      // recurrentes iniciados por el comercio) y la devuelve en la notificación.
      ...(orderRow.saveCard
        ? {
            DS_MERCHANT_PAYMETHODS: 'C',
            DS_MERCHANT_IDENTIFIER: 'REQUIRED',
            DS_MERCHANT_COF_INI: 'S',
            DS_MERCHANT_COF_TYPE: 'R',
          }
        : {}),
    };
    const merchantParameters = encodeMerchantParameters(merchantParams);
    const signature = signRequest(merchantParameters, order, cfg.secretKey);

    return {
      url: REDSYS_ENDPOINTS[cfg.environment],
      signatureVersion: REDSYS_SIGNATURE_VERSION,
      merchantParameters,
      signature,
      // Primer pago de una reserva: lo que contará Google Analytics a la vuelta
      // (null si lo manda el servidor o el negocio no lo usa).
      ...(pendingDraft && opts?.returnTo !== 'staff'
        ? {
            purchase: await browserPurchase(this.admin, linkSecrets(this.config), {
              tenantId,
              invoiceId,
            }),
          }
        : {}),
    };
  }

  /** ¿Tiene el tenant la pasarela Redsys activa? (para gatear el botón del portal). */
  async isEnabled(tenantId: string): Promise<boolean> {
    const cfg = await this.settings.getResolved(tenantId);
    return !!cfg?.enabled;
  }

  /** Estado de Redsys para gatear los botones del portal (tarjeta y Bizum). */
  async availability(tenantId: string): Promise<{
    enabled: boolean;
    bizumEnabled: boolean;
    cardEnabled: boolean;
    cardOnFileEnabled: boolean;
  }> {
    const [cfg, tenant, stripe] = await Promise.all([
      this.settings.getResolved(tenantId),
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { cardProvider: true } }),
      this.admin.tenantStripeAccount.findUnique({
        where: { tenantId },
        select: { chargesEnabled: true },
      }),
    ]);
    const enabled = !!cfg?.enabled;
    // Con la tarjeta por Stripe (Connect), Redsys queda solo para Bizum.
    const cardViaStripe = tenant?.cardProvider === 'stripe' && !!stripe?.chargesEnabled;
    return {
      enabled,
      bizumEnabled: !!(enabled && cfg?.bizumEnabled),
      cardEnabled: enabled && !cardViaStripe,
      // Se puede guardar la tarjeta para cobrar solas las próximas cuotas.
      cardOnFileEnabled: enabled && !cardViaStripe && !!cfg?.cardOnFileEnabled,
    };
  }

  /** Procesa la notificación servidor-a-servidor de Redsys. */
  async handleNotification(body: {
    Ds_MerchantParameters?: string | undefined;
    Ds_Signature?: string | undefined;
  }): Promise<void> {
    const mp = body.Ds_MerchantParameters;
    const sig = body.Ds_Signature;
    if (!mp || !sig) {
      this.logger.warn('[redsys] notificación sin parámetros/firma');
      return;
    }
    let order = '';
    try {
      const decoded = decodeMerchantParameters(mp);
      order = decoded.Ds_Order ?? decoded.DS_ORDER ?? '';
    } catch {
      this.logger.warn('[redsys] notificación con parámetros ilegibles');
      return;
    }
    const orderRow = await this.admin.redsysOrder.findUnique({ where: { order } });
    if (!orderRow) {
      this.logger.warn(`[redsys] order ${order} desconocida`);
      return;
    }
    if (orderRow.status === 'paid') {
      // Reenvío de algo ya aplicado: no cambia nada, solo se comprueba.
      await this.checkPaidOrderNotice(orderRow, mp, sig);
      return;
    }

    const cfg = await this.settings.getResolved(orderRow.tenantId);
    if (!cfg) {
      this.logger.error(`[redsys] tenant ${orderRow.tenantId} sin config; no se verifica`);
      await this.noticeUnverified(orderRow);
      return;
    }
    const { valid, params } = verifyNotification(mp, sig, cfg.secretKey);
    if (!valid) {
      this.logger.error(`[redsys] firma inválida en order ${order}`);
      await this.noticeUnverified(orderRow);
      return;
    }

    const decision = decideRedsysNotice({
      side: 'tenant',
      params,
      amountCents: orderRow.amountCents,
      cfg,
    });
    const { dsResponse } = decision;

    // Lo cobrado no es lo que se pidió: no se aplica solo, lo revisa el equipo
    // (hay dinero cobrado).
    if (decision.action === 'mismatch') {
      this.logger.error(`[redsys] order ${order}: el aviso no cuadra (${decision.mismatch})`);
      await this.orders.holdForReview(orderRow.tenantId, order, dsResponse, decision.mismatch);
      return;
    }

    if (decision.action === 'approve') {
      // Solo una notificación aplica la orden (Redsys puede reenviarla); una que
      // se quedó a medias la retoma el reenvío o el repaso de cobros.
      if (!(await this.orders.claim(orderRow.tenantId, order, dsResponse))) {
        this.logger.log(`[redsys] order ${order} ya procesada o aplicándose; ignorada`);
        return;
      }
      if (orderRow.saveCard) await this.saveCardFromNotification(orderRow, params);
      await this.orders.apply(orderRow.tenantId, order);
      // El banco aprueba lo que antes denegó (o se dio por no cobrado): el
      // equipo lo sabe, por si ya se había cobrado de otra forma.
      if (orderRow.status === 'failed') {
        await this.orders.notifyApprovedAfterDenial(orderRow);
      }
      return;
    }

    const { count } = await this.prisma.withTenant(
      (tx) =>
        tx.redsysOrder.updateMany({
          where: { order, status: { in: decision.from } },
          data: { status: 'failed', dsResponse },
        }),
      orderRow.tenantId,
    );
    if (count === 0) {
      this.logger.log(`[redsys] order ${order} ya procesada (notificación duplicada); ignorada`);
      return;
    }
    // Cobro con tarjeta guardada cuya respuesta se perdió: su pago sigue en curso.
    const inFlight = await this.admin.payment.count({
      where: {
        tenantId: orderRow.tenantId,
        gateway: 'redsys',
        gatewayPaymentId: order,
        status: { in: ['processing', 'pending'] },
      },
    });
    if (inFlight > 0) {
      await this.payments.syncFromWebhook({
        tenantId: orderRow.tenantId,
        gatewayPaymentId: order,
        newStatus: 'failed',
        failureReason: `Redsys ${dsResponse}`,
      });
    }
  }

  /**
   * Ha llegado el aviso de un pago que esperábamos y no se puede comprobar
   * (p. ej. se cambió la clave con el pago a medias): no se aplica nada, pero
   * puede haber dinero cobrado. Un aviso por pedido: la petición no está
   * autenticada y no debe poder repetirlo.
   */
  private async noticeUnverified(orderRow: {
    order: string;
    tenantId: string;
    invoiceId: string;
    status: string;
  }): Promise<void> {
    if (!['pending', 'charging', 'replaced', 'expired'].includes(orderRow.status)) return;
    const { tenantId, invoiceId, order } = orderRow;
    try {
      const already = await this.prisma.withTenant(
        (tx) =>
          tx.notification.count({
            where: { tenantId, type: 'payment.redsys_unverified', body: literalContains(order) },
          }),
        tenantId,
      );
      if (already > 0) return;
      await this.events.emitAsync(DOMAIN_EVENTS.staff_notice, {
        tenantId,
        type: 'payment.redsys_unverified',
        title: 'Aviso del TPV sin verificar',
        body: `Ha llegado el aviso del banco del pedido ${order} y no se puede comprobar con la clave configurada, así que no se ha registrado. Compruébalo en el panel del TPV y revisa la clave en Configuración → Cobros.`,
        link: `/invoices/${invoiceId}`,
        invoiceId,
      } satisfies StaffNoticePayload);
    } catch (err) {
      this.logger.error(
        `[redsys] aviso de order ${order} sin verificar no enviado: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Aviso sobre una orden ya pagada (Redsys reenvía). Si viene firmado y no
   * cuadra con lo que se pidió, se avisa al equipo. Nunca lanza: el reenvío
   * tiene que recibir su 200 aunque la comprobación no se pueda hacer.
   */
  private async checkPaidOrderNotice(
    orderRow: { order: string; tenantId: string; amountCents: number },
    mp: string,
    sig: string,
  ): Promise<void> {
    try {
      const cfg = await this.settings.getResolved(orderRow.tenantId);
      if (!cfg) return;
      const { valid, params } = verifyNotification(mp, sig, cfg.secretKey);
      if (!valid) {
        this.logger.warn(`[redsys] firma inválida en order ${orderRow.order} ya pagada`);
        return;
      }
      const decision = decideRedsysNotice({
        side: 'tenant',
        params,
        amountCents: orderRow.amountCents,
        cfg,
      });
      if (decision.action !== 'mismatch') return;
      this.logger.error(
        `[redsys] order ${orderRow.order} ya pagada: el aviso no cuadra (${decision.mismatch})`,
      );
      await this.orders.noteMismatchOnPaid(orderRow.tenantId, orderRow.order, decision.mismatch);
    } catch (err) {
      this.logger.warn(
        `[redsys] no se pudo comprobar el reenvío de la order ${orderRow.order}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Pago por referencia: guarda la tarjeta que devolvió Redsys como método de
   * pago por defecto del inquilino (las cuotas siguientes se cobran solas).
   * Nunca rompe la confirmación del pago.
   */
  private async saveCardFromNotification(
    orderRow: { order: string; tenantId: string; invoiceId: string },
    params: Record<string, string>,
  ): Promise<void> {
    const card = savedCardFromNotification(params);
    if (!card) {
      this.logger.warn(`[redsys] order ${orderRow.order} sin referencia de tarjeta`);
      return;
    }
    try {
      const invoice = await this.admin.invoice.findUnique({
        where: { id: orderRow.invoiceId },
        select: { customerId: true },
      });
      if (!invoice?.customerId) return;
      // La tarjeta nueva sustituye a la que hubiera guardada en Redsys.
      await this.admin.paymentMethod.updateMany({
        where: {
          tenantId: orderRow.tenantId,
          customerId: invoice.customerId,
          gateway: 'redsys',
          deletedAt: null,
        },
        data: { deletedAt: new Date(), isDefault: false },
      });
      await this.paymentMethods.registerResolved({
        tenantId: orderRow.tenantId,
        userId: null,
        customerId: invoice.customerId,
        gateway: 'redsys',
        type: 'card',
        token: card.identifier,
        last4: card.last4,
        brand: card.brand,
        expMonth: card.expMonth,
        expYear: card.expYear,
        networkTxnId: card.cofTxnId,
        isDefault: true,
        meta: {},
      });
    } catch (err) {
      this.logger.warn(
        `[redsys] no se pudo guardar la tarjeta de la order ${orderRow.order}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
