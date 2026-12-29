import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { NON_CASH_PAYMENT_METHODS } from '@storageos/shared';

import { assertFacilityAllowed, invoiceFacilityWhere } from '../../common/facility-scope';
import { formatEur } from '../../common/format';
import {
  insensitiveContains,
  literalContains,
  literalStartsWith,
} from '../../common/insensitive-match';
import { addAmounts, isAtLeast, isGreaterThan, subtractAmounts, toCents } from '../../common/money';
import { pageArgs, type PageRequest } from '../../common/pagination';
import { assertNotRecovering } from '../../common/recovery/recovery-mode';
import {
  PAYABLE_INVOICE_WHERE,
  assertNotInSepaRemittance,
  assertNoUnappliedDebit,
} from '../../common/sepa-remittance-guard';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type DomainEventPayload,
  type InvoiceRefundedPayload,
  type PaymentOverpaidPayload,
  type InvoicePaymentRevertedPayload,
  type PaymentDisputeWonPayload,
  type PaymentFailedPayload,
  type StaffNoticePayload,
} from '../automations/domain-events';
import { noticeCancelledContractCharge } from '../billing/cancelled-contract-notice';
import { InvoicesService, lockInvoiceRow } from '../billing/invoices.service';
import { overpaidCents } from '../billing/overpayment';
import { PrismaService } from '../database/prisma.service';

import { GoCardlessChargeService } from './gocardless/gocardless-charge.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './payment-gateway.interface';
import { PaymentMethodsService } from './payment-methods.service';
import { REDSYS_UNCERTAIN_REASONS, RedsysChargeService } from './redsys/redsys-charge.service';
import { applicationFeeCents } from './stripe-connect/stripe-connect.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { Payment, PaymentStatus, Prisma } from '@storageos/database';
import type {
  BulkInvoiceActionResultDto,
  ChargeInvoiceInput,
  PaymentDto,
  PaymentStatusValue,
  PortalChargeResultDto,
} from '@storageos/shared';

/** Un cobro que ocupa la factura: hasta que se resuelve no se lanza otro. */
const OPEN_GATEWAY_CHARGE = {
  gateway: { in: ['stripe', 'gocardless', 'redsys'] },
  status: { in: ['pending', 'processing'] },
} satisfies Prisma.PaymentWhereInput;

/** Otro cobro parcial de la misma factura tan seguido es un doble clic. */
const PARTIAL_REPEAT_WINDOW_MS = 30_000;

/** Lo que ha supuesto sumar un cobro a su factura. */
interface AppliedCharge {
  paidNow: boolean;
  /** Céntimos cobrados de más: hay que devolverlos. */
  excessCents: number;
  /** La factura ya no se cobraba (anulada o rectificada). */
  voided: boolean;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly paymentMethods: PaymentMethodsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly goCardlessCharge: GoCardlessChargeService,
    private readonly events: EventEmitter2,
    private readonly redsysCharge: RedsysChargeService,
    // `InvoicesService` se resuelve en tiempo de ejecución: Billing importa
    // Payments, así que importarlo aquí crearía un ciclo de módulos.
    private readonly moduleRef: ModuleRef,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Qué pasarelas (salvo Stripe, que se mira con `cardContext`) se pueden usar
   * ahora para cobrar un método guardado. Solo consulta las que aparecen.
   */
  private async gatewaysAvailable(
    tenantId: string,
    gateways: string[],
  ): Promise<(gateway: string) => boolean> {
    const [gc, redsys] = await Promise.all([
      gateways.includes('gocardless') ? this.goCardlessCharge.available(tenantId) : false,
      gateways.includes('redsys') ? this.redsysCharge.available(tenantId) : false,
    ]);
    return (gateway) =>
      gateway === 'gocardless' ? gc : gateway === 'redsys' ? redsys : gateway !== 'stripe';
  }

  private invoicesService(): InvoicesService {
    return this.moduleRef.get(InvoicesService, { strict: false });
  }

  /**
   * Borrador «pendiente de pago» (primera factura de una reserva online): se
   * emite al entrar el cobro. Si la emisión falla, el cobro se guarda igual
   * (el dinero ya entró) y se avisa al equipo: al emitirla queda pagada.
   */
  private async issueIfPendingPayment(tenantId: string, invoiceId: string): Promise<void> {
    try {
      await this.invoicesService().issueOnPaymentReceived({ tenantId, invoiceId });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[payments] cobro recibido sin poder emitir la factura ${invoiceId}: ${reason}`,
      );
      await this.events
        .emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId,
          type: 'invoice.issue_after_payment_failed',
          title: 'Cobro recibido sin factura emitida',
          body: 'Ha entrado el primer pago de una reserva, pero la factura no se pudo emitir. Corrige el problema y emítela: quedará pagada.',
          link: `/invoices/${invoiceId}`,
          invoiceId,
        } satisfies StaffNoticePayload)
        .catch(() => undefined);
    }
  }

  async list(
    tenantId: string,
    filters: {
      invoiceId?: string;
      customerId?: string;
      facilityId?: string;
      facilityScope?: string[] | null;
      /** Nº de factura o inquilino. */
      search?: string;
      page?: PageRequest;
    },
  ): Promise<PaymentDto[]> {
    const where: Prisma.PaymentWhereInput = {};
    if (filters.invoiceId) where.invoiceId = filters.invoiceId;
    if (filters.customerId) where.customerId = filters.customerId;
    // Alcance por local: los pagos de las facturas de ese local (las facturas
    // sin contrato se incluyen cuando no se elige un local concreto).
    const facility = invoiceFacilityWhere(filters.facilityScope, filters.facilityId);
    if (!facility) return [];
    if (Object.keys(facility).length > 0) where.invoice = facility as Prisma.InvoiceWhereInput;
    if (filters.search) {
      const q = insensitiveContains(filters.search);
      where.OR = [
        { invoice: { invoiceNumber: q } },
        { customer: { firstName: q } },
        { customer: { lastName: q } },
        { customer: { companyName: q } },
      ];
    }
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.payment.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          ...pageArgs(filters.page),
          include: {
            invoice: { select: { invoiceNumber: true } },
            customer: {
              select: {
                firstName: true,
                lastName: true,
                companyName: true,
                customerType: true,
              },
            },
          },
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async chargeInvoice(args: {
    tenantId: string;
    /** `null` cuando el cobro lo lanza el inquilino desde el portal. */
    userId: string | null;
    invoiceId: string;
    input: ChargeInvoiceInput;
    /** Locales a los que el usuario está restringido; null/undefined = todos. */
    facilityScope?: string[] | null;
    /**
     * Cobro en segundo plano (auto-charge, reintentos): si se rechaza se avisa
     * al inquilino por email. En el portal o desde el panel ya ve el resultado.
     */
    notifyCustomerOnFailure?: boolean;
    /**
     * El pagador está delante (área de clientes): si el banco pide confirmar el
     * pago, se le deja hacerlo en vez de darlo por fallido.
     */
    allowAuthentication?: boolean;
    meta: RequestMeta;
  }): Promise<PaymentDto & { authentication?: PortalChargeResultDto['authentication'] }> {
    assertNotRecovering();
    const invoice = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: { id: args.invoiceId, deletedAt: null },
          include: {
            customer: { select: { id: true } },
            contract: { select: { unit: { select: { facilityId: true } } } },
          },
        }),
      args.tenantId,
    );
    if (!invoice) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    // Alcance por local: no se puede cobrar una factura de un contrato de un
    // local fuera del scope del usuario. Las facturas sin contrato (F2/ventas)
    // no están ancladas a un local → permitidas.
    const facilityId = invoice.contract?.unit?.facilityId;
    if (facilityId) assertFacilityAllowed(args.facilityScope, facilityId);
    // Primera factura de una reserva online: borrador que se emite al cobrarse.
    const pendingDraft = invoice.status === 'draft' && invoice.issueOnPayment;
    if (invoice.status !== 'issued' && invoice.status !== 'overdue' && !pendingDraft) {
      throw new BadRequestException({
        code: 'invoice_not_payable',
        message: 'La factura no es cobrable en este estado',
      });
    }
    // Un cobro SEPA/GoCardless queda `processing` varios días sin marcar la
    // factura como pagada: sin este guard, el inquilino (o el auto-charge)
    // podría lanzar un SEGUNDO adeudo sobre la misma factura → doble cobro.
    await this.assertNoPaymentInFlight(args.tenantId, invoice.id);
    // F2 sin destinatario no tiene customer ni metodo de pago: el cobro
    // automatico via gateway no es posible. El cobro en metalico se
    // registra via `mark-paid`.
    if (!invoice.customerId) {
      throw new BadRequestException({
        code: 'invoice_without_customer',
        message: 'La factura no tiene cliente; no se puede cobrar via gateway',
      });
    }
    const invoiceCustomerId: string = invoice.customerId;
    const pending = subtractAmounts(invoice.total, invoice.amountPaid);
    const amount = args.input.amount ?? pending;
    if (amount <= 0 || isGreaterThan(amount, pending)) {
      throw new BadRequestException({
        code: 'invalid_amount',
        message: 'Importe invalido',
      });
    }
    // Justificantes de fianza que se cobran en el MISMO pago que esta factura
    // (reserva online): un solo cargo, repartido entre los documentos. Solo al
    // cobrar el total pendiente.
    const bundled =
      args.input.amount === undefined
        ? (
            await this.prisma.withTenant(
              (tx) =>
                tx.invoice.findMany({
                  where: {
                    bundledWithInvoiceId: invoice.id,
                    kind: 'deposit_receipt',
                    // También el que espera al pago de su reserva.
                    ...PAYABLE_INVOICE_WHERE,
                    deletedAt: null,
                  },
                  // Mismo orden siempre: después se bloquean sus filas.
                  orderBy: { id: 'asc' },
                  select: { id: true, total: true, amountPaid: true },
                }),
              args.tenantId,
            )
          )
            .map((r) => ({ id: r.id, amount: subtractAmounts(r.total, r.amountPaid) }))
            .filter((r) => r.amount > 0)
        : [];
    for (const r of bundled) await this.assertNoPaymentInFlight(args.tenantId, r.id);
    const chargeAmount = bundled.reduce((sum, r) => addAmounts(sum, r.amount), amount);
    // Se va a emitir al cobrar: si después no se pudiera (faltan datos fiscales,
    // NIF, certificado…), el dinero quedaría cobrado sin factura. Antes de cobrar.
    if (pendingDraft) await this.invoicesService().assertCanIssue(args.tenantId, invoice.id);

    // Stripe: con qué cuenta se cobra (la del tenant con Connect, o la de la
    // plataforma en instalaciones antiguas). Se mira fuera de la transacción.
    const cardCtx = await this.paymentMethods.cardContext(args.tenantId);
    const ctxStripeAccount = cardCtx?.mode === 'connect' ? cardCtx.accountId : null;
    // Comisión de la plataforma solo sobre la factura: la fianza es una
    // garantía que se devuelve, vaya en el mismo cargo que su factura o se
    // cobre sola (justificante de fianza).
    const feeCents =
      cardCtx?.mode === 'connect' && invoice.kind !== 'deposit_receipt'
        ? applicationFeeCents(toCents(amount), cardCtx.applicationFeePct)
        : 0;

    // Resolver payment method. Sin uno explícito, el primero que se pueda
    // cobrar ahora (el de por defecto primero): una tarjeta de Stripe guardada
    // en otra cuenta (o sin Stripe activo) se salta.
    let pmId = args.input.paymentMethodId;
    if (!pmId) {
      const candidates = await this.prisma.withTenant(
        (tx) =>
          tx.paymentMethod.findMany({
            where: {
              customerId: invoiceCustomerId,
              deletedAt: null,
              type: { in: ['card', 'sepa_debit'] },
            },
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
            select: { id: true, gateway: true, stripeAccountId: true },
          }),
        args.tenantId,
      );
      // Tampoco los de una pasarela apagada (GoCardless desactivado, Redsys sin
      // pago por referencia): cobrarlos fallaría y avisaría al inquilino de un
      // «cobro rechazado» que no lo es.
      const gatewayOn = await this.gatewaysAvailable(
        args.tenantId,
        candidates.map((c) => c.gateway),
      );
      pmId = candidates.find((pm) =>
        pm.gateway === 'stripe'
          ? !!cardCtx && (pm.stripeAccountId ?? null) === ctxStripeAccount
          : gatewayOn(pm.gateway),
      )?.id;
    } else {
      const chosenId = pmId;
      const chosen = await this.prisma.withTenant(
        (tx) =>
          tx.paymentMethod.findFirst({
            where: { id: chosenId, deletedAt: null },
            select: { gateway: true, customerId: true },
          }),
        args.tenantId,
      );
      // Primero, que sea del inquilino de la factura (más abajo se vuelve a
      // comprobar dentro de la transacción).
      if (chosen && chosen.customerId !== invoiceCustomerId) {
        throw new BadRequestException({
          code: 'payment_method_not_for_customer',
          message: 'Ese método de pago no es del inquilino de la factura.',
        });
      }
      if (chosen && chosen.gateway !== 'stripe') {
        const gatewayOn = await this.gatewaysAvailable(args.tenantId, [chosen.gateway]);
        if (!gatewayOn(chosen.gateway)) {
          throw new BadRequestException({
            code: 'payment_gateway_disabled',
            message:
              chosen.gateway === 'gocardless'
                ? 'La domiciliación por GoCardless está desactivada: no se puede cobrar con este método.'
                : 'El cobro con tarjeta guardada de Redsys está desactivado: no se puede cobrar con este método.',
          });
        }
      }
    }
    if (!pmId) {
      throw new BadRequestException({
        code: 'no_payment_method',
        message: 'No hay metodo de pago disponible para el inquilino',
      });
    }

    // === FASE 1 (reserva, tx corta) ===
    // Reserva ATÓMICA del slot de cobro ANTES de llamar al gateway: crea el
    // `payment` en estado `processing` (que cuenta en el índice único parcial
    // `payments_one_live_gateway_charge`). Con esto el cargo externo ocurre
    // FUERA de la transacción → si el commit fallara tras cobrar ya NO habría
    // cargo huérfano (siempre queda el registro reservado, que el webhook
    // reconcilia). El advisory lock serializa el doble clic; el 2º ve la reserva
    // del 1º → 409 SIN llamar al gateway (evita el doble CARGO real).
    const reserved = await this.prisma.withTenant(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text), hashtext(${invoice.id}::text))`;
      const openGatewayCharge = await tx.payment.count({
        where: { invoiceId: invoice.id, ...OPEN_GATEWAY_CHARGE },
      });
      if (openGatewayCharge > 0) {
        throw new ConflictException({
          code: 'payment_in_progress',
          message: 'Ya hay un cobro por pasarela para esta factura. Espera a que se confirme.',
        });
      }
      // El cobro manual, la anulación y las remesas bloquean la fila de la
      // factura: con ella bloqueada se comprueba que nada ha cambiado desde la
      // lectura del principio (siempre primero el consultivo y después la fila).
      await this.assertStillChargeable(tx, invoice.id, {
        pending,
        amount,
        partial: args.input.amount !== undefined,
      });
      // Redsys ya cobró esta factura y se está registrando. Los cobros
      // automáticos esperan también si hay un cobro suyo por revisar.
      const redsysUnresolved = await tx.redsysOrder.count({
        where: {
          status: { in: args.notifyCustomerOnFailure ? ['applying', 'review'] : ['applying'] },
          OR: [{ invoiceId: invoice.id }, { extraInvoiceIds: { has: invoice.id } }],
        },
      });
      if (redsysUnresolved > 0) {
        throw new ConflictException({
          code: 'payment_in_progress',
          message: 'Hay un cobro de Redsys de esta factura sin terminar de registrar.',
        });
      }
      const pm = await tx.paymentMethod.findUniqueOrThrow({ where: { id: pmId } });
      // El método elegido tiene que ser del inquilino de la factura: si no, se
      // cobraría a otra persona.
      if (pm.deletedAt || pm.customerId !== invoiceCustomerId) {
        throw new BadRequestException({
          code: 'payment_method_not_for_customer',
          message: 'Ese método de pago no es del inquilino de la factura.',
        });
      }
      // Stripe: se cobra con la cuenta del tenant (Connect) o, en instalaciones
      // antiguas, con la de la plataforma (TENANT_CARD_PAYMENTS_ENABLED). La
      // tarjeta tiene que estar guardada en esa misma cuenta.
      const pmStripeAccount = pm.stripeAccountId ?? null;
      if (pm.gateway === 'stripe') {
        if (!cardCtx) {
          throw new BadRequestException({
            code: 'card_payments_disabled',
            message:
              'El cobro con tarjeta no está disponible. Usa Redsys/Bizum o la domiciliación bancaria.',
          });
        }
        if (pmStripeAccount !== ctxStripeAccount) {
          throw new BadRequestException({
            code: 'stripe_account_changed',
            message:
              'La tarjeta guardada es de otra cuenta de Stripe. El inquilino tiene que volver a añadirla.',
          });
        }
      }
      // Solo card y sepa_debit son cobrables via gateway; bank_transfer,
      // cash y other se registran a mano con mark-paid.
      if (pm.type !== 'card' && pm.type !== 'sepa_debit') {
        throw new BadRequestException({
          code: 'payment_method_not_chargeable',
          message: 'El metodo de pago no admite cobro automatico',
        });
      }
      const tokenPlain = await this.paymentMethods.decryptToken(tx, pm.id);
      const bundledPaymentIds: { invoiceId: string; paymentId: string; amount: number }[] = [];
      for (const r of bundled) {
        const live = await tx.payment.count({
          where: { invoiceId: r.id, ...OPEN_GATEWAY_CHARGE },
        });
        if (live > 0) {
          throw new ConflictException({
            code: 'payment_in_progress',
            message: 'Ya hay un cobro en curso para la fianza. Espera a que se confirme.',
          });
        }
        await this.assertStillChargeable(tx, r.id, {
          pending: r.amount,
          amount: r.amount,
          partial: false,
        });
        const row = await tx.payment.create({
          data: {
            tenantId: args.tenantId,
            invoiceId: r.id,
            customerId: invoiceCustomerId,
            paymentMethodId: pm.id,
            amount: r.amount,
            currency: invoice.currency,
            status: 'processing',
            methodType: pm.type,
            gateway: pm.gateway,
            stripeAccountId: pm.gateway === 'stripe' ? pmStripeAccount : null,
          },
          select: { id: true },
        });
        bundledPaymentIds.push({ invoiceId: r.id, paymentId: row.id, amount: r.amount });
      }
      const created = await tx.payment.create({
        data: {
          tenantId: args.tenantId,
          invoiceId: invoice.id,
          customerId: invoiceCustomerId,
          paymentMethodId: pm.id,
          amount,
          currency: invoice.currency,
          status: 'processing',
          methodType: pm.type,
          gateway: pm.gateway,
          stripeAccountId: pm.gateway === 'stripe' ? pmStripeAccount : null,
          // Comisión de la plataforma de todo el cargo: solo la de la factura
          // (la fianza que va en él no lleva).
          ...(pm.gateway === 'stripe' && pmStripeAccount && feeCents > 0
            ? { applicationFeeAmount: feeCents / 100 }
            : {}),
        },
        select: { id: true },
      });
      return {
        paymentId: created.id,
        stripeAccount: pm.gateway === 'stripe' ? pmStripeAccount : null,
        networkTxnId: pm.networkTxnId,
        bundledPayments: bundledPaymentIds,
        gateway: pm.gateway,
        type: pm.type,
        gatewayCustomerId: pm.gatewayCustomerId,
        tokenPlain,
      };
    }, args.tenantId);

    // === FASE 2 (cargo externo, FUERA de tx) ===
    // Multi-gateway: GoCardless cobra contra el mandato (queda `processing`
    // hasta el webhook); el resto va por el gateway por defecto (Stripe). Un
    // fallo del gateway marca la reserva como `failed` (libera el slot) y relanza.
    let chargeResult: Awaited<ReturnType<typeof this.gateway.charge>>;
    try {
      chargeResult =
        reserved.gateway === 'redsys'
          ? // Tarjeta guardada en Redsys (pago por referencia): cobro sin el
            // cliente presente; se resuelve en el momento.
            await this.redsysCharge.charge({
              tenantId: args.tenantId,
              invoiceId: invoice.id,
              identifier: reserved.tokenPlain,
              cofTxnId: reserved.networkTxnId,
              amountCents: toCents(chargeAmount),
              description: `Factura ${invoice.invoiceNumber}`,
              paymentIds: [reserved.paymentId, ...reserved.bundledPayments.map((b) => b.paymentId)],
            })
          : reserved.gateway === 'gocardless'
            ? await this.goCardlessCharge.charge({
                tenantId: args.tenantId,
                mandateId: reserved.tokenPlain,
                amountCents: toCents(chargeAmount),
                currency: invoice.currency,
                description: `Factura ${invoice.invoiceNumber}`,
                idempotencyKey: `charge-${reserved.paymentId}`,
                // GoCardless admite tres claves: son las que permiten encontrar
                // el cobro si se pierde su respuesta.
                metadata: {
                  invoiceId: invoice.id,
                  tenantId: args.tenantId,
                  paymentId: reserved.paymentId,
                },
              })
            : await this.gateway.charge({
                gatewayCustomerId: reserved.gatewayCustomerId ?? '',
                paymentMethodToken: reserved.tokenPlain,
                paymentMethodType: reserved.type,
                amountCents: toCents(chargeAmount),
                currency: invoice.currency,
                description: `Factura ${invoice.invoiceNumber}`,
                metadata: {
                  invoiceId: invoice.id,
                  tenantId: args.tenantId,
                  paymentId: reserved.paymentId,
                  // Para recuperar el cobro si la respuesta de Stripe se pierde.
                  ...(reserved.bundledPayments.length > 0
                    ? {
                        bundledPaymentIds: reserved.bundledPayments
                          .map((b) => b.paymentId)
                          .join(','),
                      }
                    : {}),
                },
                offSession: !args.allowAuthentication,
                idempotencyKey: `charge-${reserved.paymentId}`,
                ...(reserved.stripeAccount
                  ? {
                      stripeAccount: reserved.stripeAccount,
                      ...(feeCents > 0 ? { applicationFeeCents: feeCents } : {}),
                    }
                  : {}),
              });
    } catch (err) {
      await this.prisma.withTenant(
        (tx) =>
          tx.payment.updateMany({
            where: {
              id: { in: [reserved.paymentId, ...reserved.bundledPayments.map((b) => b.paymentId)] },
              // Si entretanto un aviso lo ha confirmado, el cobro existe.
              status: 'processing',
            },
            data: {
              status: 'failed',
              failureReason: err instanceof Error ? err.message.slice(0, 500) : 'gateway_error',
            },
          }),
        args.tenantId,
      );
      throw err;
    }

    // El pagador está delante y el banco pide confirmar: el cargo queda
    // pendiente (si no vuelve, lo cancela el repaso de cobros sin resolver).
    const authentication: PortalChargeResultDto['authentication'] =
      chargeResult.status === 'requires_action' &&
      args.allowAuthentication &&
      chargeResult.clientSecret
        ? {
            clientSecret: chargeResult.clientSecret,
            publishableKey: this.config.get('STRIPE_PUBLISHABLE_KEY', { infer: true }),
            stripeAccount: reserved.stripeAccount,
          }
        : null;

    // Cobro pendiente de autenticación (3D Secure) en un cobro sin el cliente
    // delante: nadie lo va a completar. Se cancela en la pasarela y cuenta como
    // fallido (si no, la factura quedaría bloqueada con un pago «en curso»).
    if (chargeResult.status === 'requires_action' && !authentication) {
      const intentId = chargeResult.gatewayPaymentId;
      if (intentId) {
        await this.gateway
          .cancelCharge({
            gatewayPaymentId: intentId,
            ...(reserved.stripeAccount ? { stripeAccount: reserved.stripeAccount } : {}),
          })
          .catch((err: unknown) =>
            this.logger.warn(
              `[payments] no se pudo cancelar ${intentId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          );
      }
      chargeResult = {
        gatewayPaymentId: intentId,
        status: 'failed',
        failureReason: 'authentication_required',
      };
    }

    // Cobrado: el borrador de la reserva online se emite ahora (con su número y,
    // si toca, su registro Veri*Factu) para que el cobro se aplique a la factura.
    if (pendingDraft && chargeResult.status === 'succeeded') {
      await this.issueIfPendingPayment(args.tenantId, invoice.id);
    }

    // === FASE 3 (finalización, tx corta) ===
    // Actualiza la reserva con el resultado real + sincroniza la factura si
    // succeeded (el estado final también llega por el webhook). Un resultado
    // `unknown` (la pasarela no respondió) deja el pago en curso: lo aclara el
    // webhook, la notificación de Redsys o el repaso de cobros sin resolver.
    const status: PaymentStatus = authentication
      ? 'pending'
      : chargeResult.status === 'succeeded'
        ? 'succeeded'
        : chargeResult.status === 'processing' || chargeResult.status === 'unknown'
          ? 'processing'
          : 'failed';
    const gatewayIdData = chargeResult.gatewayPaymentId
      ? { gatewayPaymentId: chargeResult.gatewayPaymentId }
      : {};
    const failureData =
      chargeResult.failureReason && chargeResult.status !== 'unknown'
        ? { failureReason: chargeResult.failureReason }
        : {};
    let invoiceFullyPaid = false;
    const bundledPaidNow: string[] = [];
    const applied: { invoiceId: string; result: AppliedCharge }[] = [];
    const paymentRow = await this.prisma.withTenant(async (tx) => {
      // Solo esta llamada pasa la reserva de `processing` a su estado final: si
      // el webhook ya la resolvió (también puede llegar antes), no se vuelve a
      // sumar el cobro a la factura.
      const moved = await tx.payment.updateMany({
        where: { id: reserved.paymentId, status: 'processing' },
        data: {
          status,
          ...gatewayIdData,
          ...(chargeResult.status === 'succeeded' ? { paidAt: new Date() } : {}),
          ...failureData,
        },
      });
      const updated = await tx.payment.findUniqueOrThrow({
        where: { id: reserved.paymentId },
        include: {
          invoice: { select: { invoiceNumber: true } },
          customer: {
            select: {
              firstName: true,
              lastName: true,
              companyName: true,
              customerType: true,
            },
          },
        },
      });
      // Los justificantes cobrados en el mismo cargo: misma suerte que la factura.
      for (const b of reserved.bundledPayments) {
        const bMoved = await tx.payment.updateMany({
          where: { id: b.paymentId, status: 'processing' },
          data: {
            status,
            ...gatewayIdData,
            ...(chargeResult.status === 'succeeded' ? { paidAt: new Date() } : {}),
            ...failureData,
          },
        });
        if (status === 'succeeded' && bMoved.count === 1) {
          const result = await this.applyCharge(tx, b.invoiceId, b.amount, new Date());
          applied.push({ invoiceId: b.invoiceId, result });
          if (result.paidNow) bundledPaidNow.push(b.invoiceId);
        }
      }
      if (status === 'succeeded' && moved.count === 1) {
        const result = await this.applyCharge(tx, invoice.id, amount, new Date());
        applied.push({ invoiceId: invoice.id, result });
        invoiceFullyPaid = result.paidNow;
      }
      return updated;
    }, args.tenantId);
    // Un solo aviso por el cobro conjunto (el de la factura): los avisos del
    // justificante cobrado en el mismo cargo se omiten para no emitir el acceso
    // dos veces a la vez.
    if (bundledPaidNow.length > 0) {
      this.logger.debug(
        `[payments] fianzas cobradas con ${invoice.id}: ${bundledPaidNow.join(', ')}`,
      );
    }
    if (invoiceFullyPaid) await this.emitInvoicePaid(args.tenantId, invoice.id);
    for (const a of applied) {
      await this.emitOverpaid(
        args.tenantId,
        a.invoiceId,
        chargeResult.gatewayPaymentId || reserved.paymentId,
        a.result,
      );
    }
    if (reserved.gateway === 'redsys' && status === 'succeeded' && chargeResult.gatewayPaymentId) {
      await this.redsysCharge.markApplied(args.tenantId, chargeResult.gatewayPaymentId);
    }
    // Un cobro de Redsys sin respuesta clara no es un rechazo: no se avisa al
    // inquilino (la notificación de Redsys lo aplicará si se cobró).
    const uncertain = (REDSYS_UNCERTAIN_REASONS as readonly string[]).includes(
      chargeResult.failureReason ?? '',
    );
    if (chargeResult.status === 'failed' && args.notifyCustomerOnFailure && !uncertain) {
      this.emitPaymentFailed({
        tenantId: args.tenantId,
        invoiceId: invoice.id,
        customerId: invoiceCustomerId,
        amount,
        reason: chargeResult.failureReason ?? null,
      });
    }

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: chargeResult.status === 'succeeded' ? 'payment.succeeded' : 'payment.attempted',
      entityType: 'Payment',
      entityId: paymentRow.id,
      changes: {
        invoiceId: invoice.id,
        amount,
        result: chargeResult.status,
        ...(chargeResult.failureReason ? { failureReason: chargeResult.failureReason } : {}),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return { ...this.toDto(paymentRow), ...(authentication ? { authentication } : {}) };
  }

  /**
   * Con la fila de la factura bloqueada: 409 si ha cambiado desde que se leyó
   * (se ha pagado de otra forma, se ha anulado, ha entrado en una remesa…).
   */
  private async assertStillChargeable(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    expected: { pending: number; amount: number; partial: boolean },
  ): Promise<void> {
    await lockInvoiceRow(tx, invoiceId);
    const fresh = await tx.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: {
        status: true,
        issueOnPayment: true,
        deletedAt: true,
        total: true,
        amountPaid: true,
      },
    });
    const payable =
      !fresh.deletedAt &&
      (fresh.status === 'issued' ||
        fresh.status === 'overdue' ||
        (fresh.status === 'draft' && fresh.issueOnPayment));
    const pendingCents = toCents(fresh.total) - toCents(fresh.amountPaid);
    const fits = expected.partial
      ? toCents(expected.amount) <= pendingCents
      : pendingCents === toCents(expected.pending);
    if (!payable || !fits) {
      throw new ConflictException({
        code: 'invoice_changed',
        message:
          'La factura ha cambiado mientras se iba a cobrar (se ha pagado o anulado). No se ha cobrado nada: vuelve a cargarla.',
      });
    }
    await assertNotInSepaRemittance(tx, invoiceId);
    await assertNoUnappliedDebit(tx, invoiceId);
    if (!expected.partial) return;
    const justCharged = await tx.payment.count({
      where: {
        invoiceId,
        gateway: { in: ['stripe', 'gocardless', 'redsys'] },
        status: 'succeeded',
        paidAt: { gte: new Date(Date.now() - PARTIAL_REPEAT_WINDOW_MS) },
      },
    });
    if (justCharged > 0) {
      throw new ConflictException({
        code: 'duplicate_payment',
        message:
          'Se acaba de cobrar una parte de esta factura. Si es otro pago, espera unos segundos.',
      });
    }
  }

  /**
   * Suma un cobro confirmado a su factura. El incremento es atómico (no «pagado
   * leído antes + importe»): un cobro manual o un webhook simultáneos sobre la
   * misma factura no se pisan. El dinero ya ha entrado, así que se suma siempre;
   * lo que sobra se devuelve en `excessCents` para avisar.
   */
  private async applyCharge(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    amount: Prisma.Decimal | number,
    paidAt: Date,
  ): Promise<AppliedCharge> {
    const after = await tx.invoice.update({
      where: { id: invoiceId },
      data: { amountPaid: { increment: amount } },
      select: { amountPaid: true, total: true, status: true },
    });
    let paidNow = false;
    if (isAtLeast(Number(after.amountPaid), Number(after.total))) {
      // Solo la transición a `paid` avisa (un segundo pago sobre una factura ya
      // pagada no vuelve a emitir el evento).
      const flipped = await tx.invoice.updateMany({
        where: { id: invoiceId, status: { in: ['issued', 'overdue'] } },
        data: { status: 'paid', paidAt },
      });
      paidNow = flipped.count > 0;
    }
    const voided = after.status === 'cancelled' || after.status === 'rectified';
    const excessCents = voided
      ? toCents(amount)
      : Math.min(toCents(amount), Math.max(0, toCents(after.amountPaid) - toCents(after.total)));
    return { paidNow, excessCents, voided };
  }

  /** Se ha cobrado más de lo que se debía: avisa al equipo para que lo devuelva. */
  private async emitOverpaid(
    tenantId: string,
    invoiceId: string,
    gatewayPaymentId: string,
    result: AppliedCharge,
  ): Promise<void> {
    if (result.excessCents <= 0) return;
    this.logger.warn(
      `Cobro ${gatewayPaymentId} confirmado sobre la factura ${invoiceId} ${result.voided ? 'anulada' : 'ya pagada'}: ${result.excessCents / 100} € de más`,
    );
    await this.events
      .emitAsync(DOMAIN_EVENTS.payment_overpaid, {
        tenantId,
        invoiceId,
        excess: result.excessCents / 100,
        gatewayPaymentId,
        ...(result.voided ? { invoiceVoided: true } : {}),
      } satisfies PaymentOverpaidPayload)
      .catch((err: unknown) =>
        this.logger.error(
          `payment_overpaid sin avisar (${gatewayPaymentId}): ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /**
   * Tras confirmar (o abandonar) el pagador un cobro que pedía autenticación:
   * consulta la pasarela y aplica el resultado. Si sigue sin confirmar, se
   * cancela para que pueda volver a intentarlo.
   */
  async settleAuthentication(args: {
    tenantId: string;
    customerId: string;
    paymentId: string;
  }): Promise<PaymentStatus> {
    const find = () =>
      this.prisma.withTenant(
        (tx) =>
          tx.payment.findFirst({
            where: { id: args.paymentId, customerId: args.customerId, gateway: 'stripe' },
          }),
        args.tenantId,
      );
    const payment = await find();
    if (!payment) {
      throw new NotFoundException({ code: 'payment_not_found', message: 'Pago no encontrado' });
    }
    if (payment.status !== 'pending' || !payment.gatewayPaymentId) return payment.status;
    const account = payment.stripeAccountId ? { stripeAccount: payment.stripeAccountId } : {};
    const found = await this.gateway.findCharge({
      paymentId: payment.id,
      gatewayPaymentId: payment.gatewayPaymentId,
      ...account,
    });
    if (!found) return payment.status;
    const unfinished = found.status === 'requires_action' || found.status === 'failed';
    if (found.status === 'requires_action') {
      await this.gateway
        .cancelCharge({ gatewayPaymentId: found.gatewayPaymentId, ...account })
        .catch(() => undefined);
    }
    await this.syncFromWebhook({
      tenantId: args.tenantId,
      gatewayPaymentId: found.gatewayPaymentId,
      newStatus: unfinished ? 'failed' : (found.status as PaymentStatusValue),
      ...(found.status === 'succeeded' ? { paidAt: new Date() } : {}),
      ...(unfinished ? { failureReason: found.failureReason ?? 'authentication_required' } : {}),
    });
    return (await find())?.status ?? payment.status;
  }

  /**
   * Cobra N facturas en lote con el método de pago por defecto de cada cliente.
   * Procesa cada una independientemente: un fallo (sin método, ya pagada, gateway
   * rechaza…) no tumba el resto; se reporta en `failed`. Un cobro SEPA que queda
   * `processing` cuenta como iniciado con éxito.
   */
  async bulkCharge(args: {
    tenantId: string;
    userId: string;
    ids: string[];
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<BulkInvoiceActionResultDto> {
    const succeeded: string[] = [];
    const processing: string[] = [];
    const failed: BulkInvoiceActionResultDto['failed'] = [];
    const numbers = new Map(
      (
        await this.prisma.withTenant(
          (tx) =>
            tx.invoice.findMany({
              where: { id: { in: args.ids } },
              select: { id: true, invoiceNumber: true, sequenceNumber: true },
            }),
          args.tenantId,
        )
      ).map((r) => [r.id, r.sequenceNumber > 0 ? r.invoiceNumber : null]),
    );
    for (const invoiceId of args.ids) {
      try {
        const payment = await this.chargeInvoice({
          tenantId: args.tenantId,
          userId: args.userId,
          invoiceId,
          input: {},
          facilityScope: args.facilityScope ?? null,
          meta: args.meta,
        });
        // Una tarjeta rechazada no lanza: el cobro queda fallido (antes contaba
        // como cobrado en el resumen del lote).
        if (payment.status === 'succeeded') succeeded.push(invoiceId);
        else if (payment.status === 'processing' || payment.status === 'pending')
          processing.push(invoiceId);
        else
          failed.push({
            id: invoiceId,
            error: 'charge_declined',
            message: payment.failureReason
              ? `Cobro rechazado: ${payment.failureReason}`
              : 'Cobro rechazado',
            invoiceNumber: numbers.get(invoiceId) ?? null,
          });
      } catch (err) {
        let code = 'unknown_error';
        let message = 'No se ha podido cobrar';
        if (err && typeof err === 'object' && 'response' in err) {
          const res = (err as { response?: unknown }).response;
          if (res && typeof res === 'object' && 'code' in res) {
            code = String((res as { code: unknown }).code);
          }
          if (res && typeof res === 'object' && 'message' in res) {
            const m = (res as { message: unknown }).message;
            if (typeof m === 'string') message = m;
          }
        } else if (err instanceof Error) {
          code = err.message;
        }
        failed.push({
          id: invoiceId,
          error: code,
          message,
          invoiceNumber: numbers.get(invoiceId) ?? null,
        });
      }
    }
    return { succeeded, processing, failed };
  }

  /**
   * Comprueba que el inquilino tiene un método de pago por defecto COBRABLE
   * (tarjeta o adeudo SEPA/GoCardless) antes de entregar algo que se cobra en
   * el acto (tienda, pase nocturno). Lanza 400 `no_payment_method` si no hay
   * ninguno o el predeterminado no es cobrable (efectivo/transferencia). Se
   * llama ANTES de crear la venta/pase para no dejar factura ni producto
   * colgando cuando el cobro no es posible.
   */
  async assertChargeableDefaultMethod(tenantId: string, customerId: string): Promise<void> {
    const pm = await this.prisma.withTenant(
      (tx) =>
        tx.paymentMethod.findFirst({
          where: { customerId, isDefault: true, deletedAt: null },
        }),
      tenantId,
    );
    if (!pm || (pm.type !== 'card' && pm.type !== 'sepa_debit')) {
      throw new BadRequestException({
        code: 'no_payment_method',
        message:
          'No tienes un método de pago para cobrar en el acto. Añade una tarjeta o domiciliación para continuar.',
      });
    }
  }

  /**
   * Lanza 409 `payment_in_progress` si ya hay un cobro en vuelo (`processing` /
   * `pending`) sobre la factura. Un adeudo SEPA/GoCardless tarda días en
   * confirmarse y no marca la factura como pagada mientras tanto, así que sin
   * esto un segundo intento generaría un doble cobro.
   */
  async assertNoPaymentInFlight(tenantId: string, invoiceId: string): Promise<void> {
    const inFlight = await this.prisma.withTenant(async (tx) => {
      // En una remesa SEPA sin confirmar: el banco la cobrará (409 propio).
      await assertNotInSepaRemittance(tx, invoiceId);
      // Ni si el banco ya la cobró y falta aplicarlo: sería cobrarla dos veces.
      await assertNoUnappliedDebit(tx, invoiceId);
      return tx.payment.count({
        where: { invoiceId, status: { in: ['processing', 'pending'] } },
      });
    }, tenantId);
    if (inFlight > 0) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message: 'Ya hay un pago en curso para esta factura. Espera a que se confirme.',
      });
    }
  }

  /**
   * Anota el id de GoCardless en un pago nuestro que no lo tiene (se perdió la
   * respuesta) y en el justificante de fianza que iba en el mismo cargo. También
   * si el pago se había dado por no hecho y la factura ya se volvió a cobrar: el
   * cobro es real y queda registrado (al confirmarse se avisa de lo que sobre).
   */
  async adoptGoCardlessPayment(args: {
    tenantId: string;
    paymentId: string;
    gatewayPaymentId: string;
  }): Promise<boolean> {
    return this.prisma.withTenant(async (tx) => {
      const main = await tx.payment.findFirst({
        where: {
          tenantId: args.tenantId,
          id: args.paymentId,
          gateway: 'gocardless',
          OR: WITHOUT_GATEWAY_ID,
        },
        select: { id: true, invoiceId: true, createdAt: true },
      });
      if (!main) return false;
      const ids = [
        main.id,
        ...(await bundledPaymentSiblings(tx, args.tenantId, 'gocardless', main)),
      ];
      const { count } = await tx.payment.updateMany({
        where: { tenantId: args.tenantId, id: { in: ids }, OR: WITHOUT_GATEWAY_ID },
        data: { gatewayPaymentId: args.gatewayPaymentId },
      });
      return count > 0;
    }, args.tenantId);
  }

  /**
   * Un cobro que figuraba como no hecho se ha confirmado y, mientras, la factura
   * tuvo otro: aunque quepan los dos (cobros parciales), puede ser la misma
   * cuota pagada dos veces.
   */
  private async noticeRecoveredCharge(
    tenantId: string,
    payment: { id: string; invoiceId: string; createdAt: Date; amount: Prisma.Decimal },
    gatewayPaymentId: string,
  ): Promise<void> {
    const others = await this.prisma.withTenant(
      (tx) =>
        tx.payment.count({
          where: {
            tenantId,
            invoiceId: payment.invoiceId,
            id: { not: payment.id },
            createdAt: { gt: payment.createdAt },
            status: { in: ['pending', 'processing', 'succeeded'] },
            methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
          },
        }),
      tenantId,
    );
    if (others === 0) return;
    await this.noticeReview({
      tenantId,
      invoiceId: payment.invoiceId,
      title: 'Posible cobro duplicado',
      body: `La pasarela ha confirmado ${gatewayPaymentId} (${formatEur(Number(payment.amount))}), un cobro que figuraba como no hecho, y la factura tiene otro posterior. Ha quedado registrado: comprueba si es el mismo pago dos veces y devuelve el que sobre.`,
    });
  }

  private async noticeReview(args: {
    /** Por defecto, `payment.overpaid`. */
    type?: string;
    tenantId: string;
    invoiceId: string;
    title: string;
    body: string;
    /** No repetir el aviso si ya hay uno igual que hable de esto. */
    once?: string;
  }): Promise<void> {
    const { once, type = 'payment.overpaid' } = args;
    if (once) {
      const already = await this.prisma.withTenant(
        (tx) =>
          tx.notification.findFirst({
            where: {
              tenantId: args.tenantId,
              type,
              title: args.title,
              body: literalContains(once),
            },
            select: { id: true },
          }),
        args.tenantId,
      );
      if (already) return;
    }
    await this.events
      .emitAsync(DOMAIN_EVENTS.staff_notice, {
        tenantId: args.tenantId,
        type,
        title: args.title,
        body: args.body,
        link: `/invoices/${args.invoiceId}`,
        invoiceId: args.invoiceId,
      } satisfies StaffNoticePayload)
      .catch((err: unknown) =>
        this.logger.error(
          `Aviso «${args.title}» sin enviar (factura ${args.invoiceId}): ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /**
   * Aviso de GoCardless de que un cobro se ha hecho efectivo (`confirmed`,
   * `paid_out`). Sus avisos pueden llegar desordenados: si aquí el cobro ya
   * consta fallido o devuelto, manda lo que diga GoCardless ahora, no el aviso.
   * Lanza si no se le puede preguntar (para que lo reenvíe).
   */
  async syncGoCardlessCollected(args: {
    tenantId: string;
    gatewayPaymentId: string;
  }): Promise<void> {
    const { tenantId, gatewayPaymentId } = args;
    const collected = { tenantId, gatewayPaymentId, newStatus: 'succeeded' as const };
    await this.syncFromWebhook({ ...collected, paidAt: new Date(), onlyOpen: true });
    const closed = await this.prisma.withTenant(
      (tx) =>
        tx.payment.findMany({
          where: { tenantId, gateway: 'gocardless', gatewayPaymentId, status: 'failed' },
          select: { invoiceId: true, returnedAt: true, invoice: { select: { kind: true } } },
        }),
      tenantId,
    );
    if (closed.length === 0) return;
    const found = await this.goCardlessCharge.findCharge({ tenantId, gatewayPaymentId });
    if (found && found.status !== 'succeeded') {
      this.logger.log(
        `Aviso de cobro atrasado de ${gatewayPaymentId}: en GoCardless está ${found.status}`,
      );
      return;
    }
    const review = closed.filter((p) => !found || p.returnedAt);
    // Un cargo conjunto se avisa por la factura, no por su fianza.
    const target =
      review.find((p) => p.invoice?.kind !== 'deposit_receipt')?.invoiceId ?? review[0]?.invoiceId;
    if (target) {
      await this.noticeReview({
        tenantId,
        invoiceId: target,
        title: 'Cobro por comprobar en GoCardless',
        body: `GoCardless avisa de que el cobro ${gatewayPaymentId} se ha hecho efectivo, pero aquí consta como devuelto o fallido. No se ha cambiado nada: compruébalo en GoCardless y, si el dinero ha entrado, regístralo en la factura.`,
        once: gatewayPaymentId,
      });
    }
    if (found) await this.syncFromWebhook({ ...collected, paidAt: new Date() });
  }

  /**
   * Sincroniza un payment con el estado real del gateway (llamado desde
   * el webhook handler).
   *
   * Idempotencia: Stripe reintenta webhooks (duplicados garantizados) y puede
   * entregarlos desordenados; ademas `chargeInvoice` ya deja el payment en
   * `succeeded` y suma a `invoice.amountPaid` cuando el cargo off-session se
   * confirma en sincrono. Solo la PRIMERA transicion a `succeeded` debe sumar
   * al `amountPaid`; un evento repetido o uno que llegue tras un estado
   * terminal (succeeded/refunded) es no-op. Un cobro devuelto (`returnedAt`)
   * tampoco vuelve a cobrado por un aviso atrasado: solo al ganar la disputa.
   */
  async syncFromWebhook(args: {
    tenantId: string;
    gatewayPaymentId: string;
    newStatus: PaymentStatusValue;
    paidAt?: Date;
    failureReason?: string;
    /**
     * Ids de nuestros pagos que van en los metadatos del cobro de Stripe. Si la
     * respuesta del cobro se perdió (corte de red), el pago quedó sin el id de
     * Stripe: con ellos se recupera en vez de perder el dinero cobrado.
     */
    paymentIdsHint?: string[];
    /** Solo si sigue en curso: uno que ya consta fallido no se toca. */
    onlyOpen?: boolean;
  }): Promise<void> {
    const findGroup = () =>
      this.prisma.withTenant(
        (tx) =>
          tx.payment.findMany({
            where: { gatewayPaymentId: args.gatewayPaymentId },
            include: { invoice: { select: { kind: true } } },
            orderBy: { createdAt: 'asc' },
          }),
        args.tenantId,
      );
    // Un cargo puede cubrir varios documentos (factura + justificante de
    // fianza cobrados juntos): todos sus pagos comparten el id de la pasarela.
    let group = await findGroup();
    const hint = args.paymentIdsHint ?? [];
    if (group.length === 0 && hint.length > 0) {
      const adopted = await this.prisma.withTenant(
        (tx) =>
          tx.payment.updateMany({
            where: {
              id: { in: hint },
              gateway: 'stripe',
              gatewayPaymentId: null,
            },
            data: { gatewayPaymentId: args.gatewayPaymentId },
          }),
        args.tenantId,
      );
      if (adopted.count > 0) {
        this.logger.warn(
          `Cobro ${args.gatewayPaymentId} recuperado por sus metadatos (${adopted.count} pagos)`,
        );
        group = await findGroup();
      }
    }
    if (group.length === 0) {
      this.logger.warn(
        `Webhook recibido para payment desconocido ${args.gatewayPaymentId} (tenant ${args.tenantId})`,
      );
      return;
    }
    const isGroup = group.length > 1;
    for (const existing of group) {
      // En un cobro conjunto solo avisa la factura (no el justificante).
      const silent = isGroup && existing.invoice?.kind === 'deposit_receipt';
      await this.syncOneFromWebhook(args, existing, silent);
    }
  }

  private async syncOneFromWebhook(
    args: {
      tenantId: string;
      gatewayPaymentId: string;
      newStatus: PaymentStatusValue;
      paidAt?: Date;
      failureReason?: string;
      onlyOpen?: boolean;
    },
    existing: {
      id: string;
      status: PaymentStatus;
      invoiceId: string | null;
      customerId: string | null;
      amount: Prisma.Decimal;
      createdAt: Date;
      returnedAt: Date | null;
    },
    silent: boolean,
  ): Promise<void> {
    const terminalStatuses: PaymentStatus[] = ['succeeded', 'refunded', 'partially_refunded'];
    // Un cobro resuelto no vuelve a estar en curso.
    if (args.newStatus === 'processing' || args.onlyOpen) terminalStatuses.push('failed');
    let applied: AppliedCharge | null = null;
    let transitioned = false;
    // Cobro confirmado de la primera factura de una reserva online (borrador que
    // se emite al cobrarse): se emite antes de aplicar el cobro.
    if (
      args.newStatus === 'succeeded' &&
      existing.invoiceId &&
      !existing.returnedAt &&
      !terminalStatuses.includes(existing.status)
    ) {
      await this.issueIfPendingPayment(args.tenantId, existing.invoiceId);
    }
    await this.prisma.withTenant(async (tx) => {
      // Transición ATÓMICA: solo cambia si el pago no está ya en ese estado ni en
      // uno terminal. Dos webhooks distintos que llegan a la vez para el mismo
      // cobro (`confirmed` + `paid_out` de GoCardless, reintentos de Stripe con
      // otro id de evento…) ya no suman dos veces el cobro a la factura.
      const moved = await tx.payment.updateMany({
        where: {
          id: existing.id,
          status: { notIn: [...terminalStatuses, args.newStatus as PaymentStatus] },
          returnedAt: null,
        },
        data: {
          status: args.newStatus as PaymentStatus,
          ...(args.paidAt ? { paidAt: args.paidAt } : {}),
          ...(args.failureReason ? { failureReason: args.failureReason } : {}),
        },
      });
      if (moved.count === 0) return;
      transitioned = true;
      if (args.newStatus === 'succeeded' && existing.invoiceId) {
        applied = await this.applyCharge(
          tx,
          existing.invoiceId,
          existing.amount,
          args.paidAt ?? new Date(),
        );
      }
    }, args.tenantId);
    if (!transitioned) {
      this.logger.log(
        `Webhook ignorado para payment ${existing.id}: status ${existing.status} -> ${args.newStatus} (duplicado, devuelto o estado terminal)`,
      );
      return;
    }
    if (args.newStatus === 'succeeded' && existing.invoiceId && !silent) {
      await noticeCancelledContractCharge(
        this.prisma,
        this.events,
        args.tenantId,
        existing.invoiceId,
      );
    }
    // La asignación va dentro de la transacción: TypeScript no la ve.
    const result = applied as AppliedCharge | null;
    if (result && existing.invoiceId) {
      if (result.paidNow && !silent) await this.emitInvoicePaid(args.tenantId, existing.invoiceId);
      if (result.excessCents > 0) {
        await this.emitOverpaid(args.tenantId, existing.invoiceId, args.gatewayPaymentId, result);
      } else if (existing.status === 'failed' && !silent) {
        await this.noticeRecoveredCharge(
          args.tenantId,
          { ...existing, invoiceId: existing.invoiceId },
          args.gatewayPaymentId,
        );
      }
    }
    // Un adeudo o cobro que se resuelve rechazado después (SEPA, 3DS…): el
    // inquilino no estaba delante, así que se le avisa.
    if (args.newStatus === 'failed' && existing.invoiceId && !silent) {
      this.emitPaymentFailed({
        tenantId: args.tenantId,
        invoiceId: existing.invoiceId,
        customerId: existing.customerId,
        amount: Number(existing.amount),
        reason: args.failureReason ?? null,
      });
    }
  }

  private emitPaymentFailed(p: PaymentFailedPayload): void {
    this.events.emit(DOMAIN_EVENTS.payment_failed, {
      ...p,
      reason: friendlyFailureReason(p.reason),
    } satisfies PaymentFailedPayload);
  }

  /**
   * Evento `invoice_paid` para los cobros por pasarela (Stripe, GoCardless),
   * igual que lo emite el cobro manual: reactiva el acceso cortado por impago,
   * emite el PIN del primer pago, cierra expedientes de impago, push al
   * inquilino, notificación al staff, webhooks salientes y automatizaciones.
   * Best-effort: nunca rompe el cobro.
   */
  private async emitInvoicePaid(tenantId: string, invoiceId: string): Promise<void> {
    try {
      const inv = await this.prisma.withTenant(
        (tx) =>
          tx.invoice.findFirst({
            where: { id: invoiceId },
            select: {
              invoiceNumber: true,
              total: true,
              paidAt: true,
              customerId: true,
              customer: { select: { email: true } },
            },
          }),
        tenantId,
      );
      if (!inv) return;
      const payload: DomainEventPayload = {
        tenantId,
        entityType: 'invoice',
        entityId: invoiceId,
        customerId: inv.customerId,
        recipientEmail: inv.customer?.email ?? null,
        scope: {
          invoice: {
            number: inv.invoiceNumber,
            total: Number(inv.total).toFixed(2),
            paidAt: (inv.paidAt ?? new Date()).toISOString(),
          },
        },
      };
      this.events.emit(DOMAIN_EVENTS.invoice_paid, payload);
    } catch (err) {
      this.logger.warn(
        `invoice_paid no emitido para ${invoiceId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Sincroniza un refund hecho en el gateway (p.ej. desde el dashboard de
   * Stripe) a partir del webhook `charge.refunded`. Stripe manda
   * `amount_refunded` ACUMULADO, asi que la sincronizacion es por delta
   * contra `payment.refundedAmount`: un webhook repetido o atrasado
   * (delta <= 0) es no-op, lo que la hace idempotente por construccion.
   * Propaga el delta a la invoice asociada con los mismos estados que el
   * refund manual (`InvoicesService.refund`), capando en `total`.
   */
  async syncRefundFromWebhook(args: {
    tenantId: string;
    gatewayPaymentId: string;
    /** Acumulado reembolsado segun el gateway, en unidades de moneda (EUR). */
    amountRefunded: number;
  }): Promise<void> {
    // Cargo conjunto (factura + fianza): el acumulado devuelto se reparte en
    // orden, primero la factura y después el justificante.
    const group = await this.prisma.withTenant(
      (tx) =>
        tx.payment.findMany({
          where: { gatewayPaymentId: args.gatewayPaymentId },
          include: { invoice: { select: { kind: true } } },
          orderBy: { createdAt: 'asc' },
        }),
      args.tenantId,
    );
    if (group.length === 0) {
      this.logger.warn(
        `charge.refunded para payment desconocido ${args.gatewayPaymentId} (tenant ${args.tenantId})`,
      );
      return;
    }
    group.sort(
      (a, b) =>
        Number(a.invoice?.kind === 'deposit_receipt') -
        Number(b.invoice?.kind === 'deposit_receipt'),
    );
    let remainingCents = toCents(args.amountRefunded);
    for (const p of group) {
      const allocCents = Math.min(remainingCents, toCents(p.amount));
      remainingCents -= allocCents;
      await this.syncOneRefund(args.tenantId, p, allocCents / 100);
    }
  }

  private async syncOneRefund(
    tenantId: string,
    existing: { id: string; invoiceId: string | null },
    amountRefunded: number,
  ): Promise<void> {
    const args = { tenantId, amountRefunded };
    let delta = 0;
    /** La parte de lo devuelto que era un cobro de más (no se abona). */
    let excessCents = 0;
    await this.prisma.withTenant(async (tx) => {
      // Pago bloqueado + lectura fresca: dos `charge.refunded` seguidos (o el
      // reembolso hecho desde la app a la vez) no calculan el delta sobre la
      // misma lectura vieja → el reembolso no se suma dos veces a la factura.
      await tx.$queryRaw`SELECT id FROM payments WHERE id = ${existing.id}::uuid FOR UPDATE`;
      const fresh = await tx.payment.findUniqueOrThrow({
        where: { id: existing.id },
        select: { refundedAmount: true, amount: true, methodType: true },
      });
      delta = subtractAmounts(args.amountRefunded, fresh.refundedAmount);
      if (delta <= 0) return;
      const fullyRefunded = isAtLeast(args.amountRefunded, fresh.amount);
      let invoice = null;
      if (existing.invoiceId) {
        await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${existing.invoiceId}::uuid FOR NO KEY UPDATE`;
        invoice = await tx.invoice.findUniqueOrThrow({
          where: { id: existing.invoiceId },
          include: {
            payments: {
              where: { methodType: 'credit_note', status: 'succeeded' },
              select: { amount: true },
            },
          },
        });
        const compensated = invoice.payments.reduce((sum, p) => sum + toCents(p.amount), 0) / 100;
        excessCents = Math.min(toCents(delta), overpaidCents({ ...invoice, compensated }));
      }
      await tx.payment.update({
        where: { id: existing.id },
        data: {
          refundedAmount: args.amountRefunded,
          refundedAt: new Date(),
          status: fullyRefunded ? 'refunded' : 'partially_refunded',
        },
      });
      const record = {
        tenantId,
        paymentId: existing.id,
        via: 'external',
        method: fresh.methodType,
        reason: 'Devuelto desde la pasarela',
      };
      if (invoice && excessCents > 0) {
        await tx.invoice.update({
          where: { id: invoice.id },
          data: { amountPaid: { decrement: excessCents / 100 } },
        });
        await tx.invoiceRefund.create({
          data: { ...record, invoiceId: invoice.id, amount: excessCents / 100, excess: true },
        });
        delta = subtractAmounts(delta, excessCents / 100);
      }
      if (invoice && delta > 0) {
        const total = Number(invoice.total);
        const newInvoiceRefunded = Math.min(addAmounts(invoice.amountRefunded, delta), total);
        const invoiceFully = isAtLeast(newInvoiceRefunded, total);
        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountRefunded: newInvoiceRefunded,
            status: invoiceFully ? 'refunded' : 'partially_refunded',
          },
        });
        // Devolución hecha fuera de la app (en el panel de la pasarela).
        await tx.invoiceRefund.create({
          data: { ...record, invoiceId: invoice.id, amount: delta },
        });
      }
    }, args.tenantId);
    if (delta <= 0 && excessCents === 0) {
      this.logger.log(
        `charge.refunded ignorado para payment ${existing.id}: acumulado ${args.amountRefunded} ya registrado`,
      );
      return;
    }
    this.logger.log(
      `charge.refunded sincronizado: payment ${existing.id} refundedAmount=${args.amountRefunded} (delta ${delta.toFixed(2)})`,
    );
    // Devolución hecha desde la pasarela → abono por lo devuelto (el listener
    // ignora los justificantes de fianza).
    if (existing.invoiceId && delta > 0) {
      this.events.emit(DOMAIN_EVENTS.invoice_refunded, {
        tenantId,
        invoiceId: existing.invoiceId,
        amount: delta,
      } satisfies InvoiceRefundedPayload);
    }
  }

  /**
   * La pasarela da por fallida una devolución que ya se había registrado (cuenta
   * cerrada, tarjeta caducada…). No se deshace nada solo: la rectificativa ya
   * está emitida. Se avisa una vez al equipo.
   */
  async noticeRefundFailed(args: {
    tenantId: string;
    gatewayRefundId: string;
    gatewayPaymentId?: string | null;
    /** En euros, si la pasarela lo dice. */
    amount?: number | null;
  }): Promise<void> {
    const { tenantId, gatewayRefundId, gatewayPaymentId } = args;
    const found = await this.prisma.withTenant(async (tx) => {
      const refund = await tx.invoiceRefund.findFirst({
        where: { tenantId, gatewayRefundId },
        select: { invoiceId: true, amount: true },
      });
      if (refund) return { invoiceId: refund.invoiceId, amount: Number(refund.amount) };
      if (!gatewayPaymentId) return null;
      const payment = await tx.payment.findFirst({
        where: { tenantId, gatewayPaymentId, invoiceId: { not: null } },
        orderBy: { createdAt: 'asc' },
        select: { invoiceId: true },
      });
      return payment?.invoiceId
        ? { invoiceId: payment.invoiceId, amount: args.amount ?? null }
        : null;
    }, tenantId);
    if (!found) return;
    const amount = args.amount ?? found.amount;
    await this.noticeReview({
      type: 'payment.refund_review',
      tenantId,
      invoiceId: found.invoiceId,
      title: 'Devolución no realizada',
      body: `La pasarela dice que la devolución ${gatewayRefundId}${amount ? ` de ${formatEur(amount)}` : ''} no ha llegado al pagador. En la factura sigue constando como devuelta: compruébalo y devuélvele el dinero por otra vía.`,
      once: gatewayRefundId,
    });
  }

  /**
   * GoCardless da por cancelado, caducado o rechazado un mandato: se quita el
   * método guardado (sus cobros fallarían) y se avisa.
   */
  async retireGoCardlessMandate(tenantId: string, mandateId: string): Promise<void> {
    const retired = await this.paymentMethods.retireGoCardlessMandate(tenantId, mandateId);
    for (const method of retired) {
      await this.events
        .emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId,
          type: 'payment.mandate_cancelled',
          title: 'Domiciliación cancelada en GoCardless',
          body: 'GoCardless ha dado de baja la domiciliación de un inquilino: se ha quitado de sus métodos de pago. Pídele que la vuelva a autorizar.',
          link: `/customers/${method.customerId}`,
        } satisfies StaffNoticePayload)
        .catch((err: unknown) =>
          this.logger.error(
            `Aviso de mandato cancelado sin enviar: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }
  }

  /**
   * Sincroniza una disputa del gateway (webhook `charge.dispute.created`).
   * Para SEPA esto es la via por la que llegan las devoluciones bancarias
   * post-liquidacion (R-transactions): el banco del cliente revierte un
   * cargo que ya estaba `succeeded`, hasta 8 semanas despues.
   *
   * Idempotente: solo resta de la invoice un payment en `succeeded`; un dispute
   * duplicado (el primero ya dejo el payment en `failed`) es no-op, asi
   * que nunca se resta dos veces. Si llega antes que el aviso de «cobrado», el
   * payment en curso queda devuelto sin haber contado nunca.
   */
  async syncDisputeFromWebhook(args: {
    tenantId: string;
    gatewayPaymentId: string;
    reason?: string;
  }): Promise<void> {
    // La disputa es del cargo entero: revierte todos sus documentos.
    const group = await this.prisma.withTenant(
      (tx) => tx.payment.findMany({ where: { gatewayPaymentId: args.gatewayPaymentId } }),
      args.tenantId,
    );
    if (group.length === 0) {
      this.logger.warn(
        `charge.dispute para payment desconocido ${args.gatewayPaymentId} (tenant ${args.tenantId})`,
      );
      return;
    }
    for (const existing of group) await this.syncOneDispute(args, existing);
  }

  /**
   * `charge.dispute.closed`: ganada, o consulta cerrada sin retirar el dinero
   * → el cobro que se revirtió al abrirse vuelve a contar (lo hace facturación,
   * que avisa al equipo si la factura ya se pagó de otra forma). Perdida: ya
   * estaba revertido, no hay nada más que hacer.
   */
  async syncDisputeClosedFromWebhook(args: {
    tenantId: string;
    gatewayPaymentId: string;
    status: string | undefined;
  }): Promise<void> {
    if (args.status !== 'won' && args.status !== 'warning_closed') return;
    const reverted = await this.prisma.withTenant(
      (tx) =>
        tx.payment.findMany({
          where: {
            gatewayPaymentId: args.gatewayPaymentId,
            status: 'failed',
            returnedAt: { not: null },
            failureReason: { startsWith: 'disputed:' },
          },
          select: { id: true, invoiceId: true, amount: true },
        }),
      args.tenantId,
    );
    for (const payment of reverted) {
      if (!payment.invoiceId) continue;
      this.events.emit(DOMAIN_EVENTS.payment_dispute_won, {
        tenantId: args.tenantId,
        invoiceId: payment.invoiceId,
        paymentId: payment.id,
        amount: Number(payment.amount),
      } satisfies PaymentDisputeWonPayload);
    }
  }

  private async syncOneDispute(
    args: { tenantId: string; gatewayPaymentId: string; reason?: string },
    existing: { id: string; invoiceId: string | null; amount: Prisma.Decimal },
  ): Promise<void> {
    let reverted = false;
    let backToOverdue = false;
    /** Lo que ya se había devuelto del cobro disputado, y lo que retira el banco. */
    let alreadyRefunded = 0;
    let taken = 0;
    await this.prisma.withTenant(async (tx) => {
      const data = {
        status: 'failed',
        failureReason: `disputed: ${args.reason ?? 'unknown'}`,
        returnedAt: new Date(),
      } as const;
      // La devolución se ha adelantado al aviso de «cobrado»: aún no se había
      // sumado a la factura, así que no hay nada que restar. Va primero: si el
      // «cobrado» se está aplicando a la vez, espera a que termine y entonces
      // el pago ya está `succeeded`.
      const early = await tx.payment.updateMany({
        where: { id: existing.id, status: { in: ['pending', 'processing'] } },
        data,
      });
      if (early.count > 0) return;
      // Solo el primero que pasa el pago de `succeeded` a `failed` resta el
      // importe: una disputa y un `charged_back` simultáneos no restan dos veces.
      const moved = await tx.payment.updateMany({
        where: { id: existing.id, status: { in: ['succeeded', 'partially_refunded'] } },
        data,
      });
      if (moved.count === 0) return;
      reverted = true;
      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: existing.id },
        select: { refundedAmount: true },
      });
      alreadyRefunded = Number(payment.refundedAmount);
      taken = subtractAmounts(existing.amount, payment.refundedAmount);
      if (existing.invoiceId) {
        await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${existing.invoiceId}::uuid FOR NO KEY UPDATE`;
        const invoice = await tx.invoice.findUniqueOrThrow({
          where: { id: existing.invoiceId },
        });
        const newPaid = Math.max(0, subtractAmounts(invoice.amountPaid, taken));
        // Con un cobro de más, puede seguir pagada del todo.
        const stillPaid = isAtLeast(newPaid, Number(invoice.total));
        // Si la factura estaba cobrada del todo, vuelve a estar pendiente:
        // overdue si ya vencio (lo normal, el dispute llega semanas despues),
        // issued si por lo que sea aun no.
        const reopen = invoice.status === 'paid' && !stillPaid;
        const revertedStatus = reopen
          ? invoice.dueDate && invoice.dueDate.getTime() < Date.now()
            ? 'overdue'
            : 'issued'
          : invoice.status;
        backToOverdue = reopen && revertedStatus === 'overdue';
        await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountPaid: newPaid,
            status: revertedStatus,
            ...(reopen ? { paidAt: null } : {}),
          },
        });
      }
    }, args.tenantId);
    if (!reverted) {
      this.logger.log(
        `charge.dispute ignorado para payment ${existing.id}: no había nada que restar (en curso o ya revertido)`,
      );
      return;
    }
    this.logger.warn(
      `charge.dispute sincronizado: payment ${existing.id} revertido (${taken} EUR, reason=${args.reason ?? 'unknown'})`,
    );
    // Parte ya devuelta y abonada: la factura no vuelve sola a impagos.
    if (alreadyRefunded > 0 && existing.invoiceId) {
      await this.noticeReview({
        type: 'payment.refund_review',
        tenantId: args.tenantId,
        invoiceId: existing.invoiceId,
        title: 'Disputa de un cobro devuelto en parte',
        body: `El banco ha retirado ${formatEur(taken)} de un cobro del que ya se habían devuelto ${formatEur(alreadyRefunded)}. Revisa la factura y reclama lo que corresponda: no se reclama sola (cobro ${args.gatewayPaymentId}).`,
        once: args.gatewayPaymentId,
      });
    }
    // Cobro devuelto: el escalado de impagos empieza de cero desde hoy.
    if (backToOverdue && existing.invoiceId) {
      this.events.emit(DOMAIN_EVENTS.invoice_payment_reverted, {
        tenantId: args.tenantId,
        invoiceId: existing.invoiceId,
      } satisfies InvoicePaymentRevertedPayload);
    }
  }

  private toDto(
    row: Payment & {
      invoice?: { invoiceNumber: string } | null;
      customer?: {
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
        customerType: 'individual' | 'business';
      } | null;
    },
  ): PaymentDto {
    const customerName = row.customer
      ? row.customer.customerType === 'business'
        ? (row.customer.companyName ?? 'Empresa')
        : [row.customer.firstName, row.customer.lastName].filter(Boolean).join(' ').trim() ||
          'Sin nombre'
      : row.customerId
        ? 'Inquilino'
        : 'Sin cliente (F2)';
    return {
      id: row.id,
      invoiceId: row.invoiceId,
      invoiceNumber: row.invoice?.invoiceNumber ?? null,
      customerId: row.customerId,
      customerName,
      paymentMethodId: row.paymentMethodId,
      amount: Number(row.amount),
      currency: row.currency,
      status: row.status as PaymentStatusValue,
      methodType: row.methodType,
      gateway: row.gateway,
      gatewayPaymentId: row.gatewayPaymentId,
      paidAt: row.paidAt ? row.paidAt.toISOString() : null,
      refundedAt: row.refundedAt ? row.refundedAt.toISOString() : null,
      refundedAmount: Number(row.refundedAmount),
      failureReason: row.failureReason,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

/** Sin id de la pasarela (incluidos los inventados de antes en GoCardless). */
const WITHOUT_GATEWAY_ID: Prisma.PaymentWhereInput[] = [
  { gatewayPaymentId: null },
  { gatewayPaymentId: literalStartsWith('gc_failed_') },
];

/**
 * Justificantes de fianza que iban en el mismo cargo que un pago: se crean a la
 * vez que él, sobre el justificante enlazado a su factura.
 */
export async function bundledPaymentSiblings(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  tenantId: string,
  gateway: 'stripe' | 'gocardless',
  main: { invoiceId: string | null; createdAt: Date },
): Promise<string[]> {
  if (!main.invoiceId) return [];
  const rows = await db.payment.findMany({
    where: {
      tenantId,
      gateway,
      invoice: { kind: 'deposit_receipt', bundledWithInvoiceId: main.invoiceId },
      createdAt: {
        gte: new Date(main.createdAt.getTime() - 60_000),
        lte: new Date(main.createdAt.getTime() + 60_000),
      },
    },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** Motivo de rechazo legible para el inquilino (códigos de Stripe/GoCardless). */
function friendlyFailureReason(code: string | null): string | null {
  if (!code) return null;
  const c = code.toLowerCase();
  if (c.includes('insufficient')) return 'fondos insuficientes';
  if (c.includes('expired')) return 'tarjeta caducada';
  if (c.includes('declined') || c.includes('refused')) return 'pago rechazado por el banco';
  if (c.includes('mandate') || c.includes('cancelled')) return 'la domiciliación no está activa';
  return null;
}

/** Ids de nuestros pagos en los metadatos de un cobro de Stripe. */
export function paymentIdsFromMetadata(metadata: unknown): string[] {
  const m = (metadata ?? {}) as Record<string, unknown>;
  const ids: string[] = [];
  if (typeof m.paymentId === 'string' && m.paymentId) ids.push(m.paymentId);
  if (typeof m.bundledPaymentIds === 'string') {
    ids.push(...m.bundledPaymentIds.split(',').filter(Boolean));
  }
  return ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
}
