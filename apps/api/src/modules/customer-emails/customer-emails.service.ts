import { randomBytes } from 'node:crypto';

import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import {
  resolveCustomerEmailSettings,
  type AutomationTriggerValue,
  type CustomerEmailKind,
  type CustomerEmailSettingsDto,
  type UpdateCustomerEmailSettingsInput,
  replyAddressOf,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { linkSecrets } from '../../common/crypto/link-keys';
import { paymentHeadId } from '../../common/first-payment';
import {
  loadFirstPayment,
  loadPendingFirstPayment,
  type FirstPaymentDue,
} from '../../common/first-payment';
import { invoiceDownloadKey, invoiceDownloadUrl } from '../../common/invoice-download-token';
import { loadInvoicePaymentHint, manualPaymentHint } from '../../common/invoice-payment-hint';
import { isPendingOnlineBookingInvoice } from '../../common/online-booking';
import { withWildcardSubdomains } from '../../common/platform-subdomains';
import { tenantBookingUrl, tenantPortalLoginUrl } from '../../common/portal-url';
import { issueSigningToken, tenantSignUrl } from '../../common/signing-link';
import { tenantHasFeature } from '../../common/tenant-features';
import { termMonths } from '../../common/term-months';
import { claimAlert } from '../admin/alert-state';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type BookingExpiredPayload,
  type ContractDepositSettledPayload,
  type ContractPriceNoticePayload,
  type ContractRenewedPayload,
  type CustomerMessagePayload,
  type DomainEventPayload,
  type FirstPaymentPendingPayload,
  type KeypadNumberChangedPayload,
  type PaymentFailedPayload,
  type ReservationExpiringPayload,
  type SepaRemittanceCreatedPayload,
  type UnitRequestResolvedPayload,
  type CustomerNotifyPayload,
} from '../automations/domain-events';
import { CommunicationsService } from '../communications/communications.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import {
  renderCustomerEmail,
  type CustomerEmailData,
  type InvoicePaymentHint,
} from './customer-emails.templates';

import type { Env } from '../../config/env.schema';
import type { Prisma } from '@storageos/database';

/** Como mucho un correo por mensajes del equipo cada 15 minutos por inquilino. */
const STAFF_MESSAGE_EMAIL_GAP_MINUTES = 15;

interface Recipient {
  customerId: string;
  email: string;
  name: string;
  /** Idioma del inquilino (`es` / `en`). */
  locale: string;
}

/**
 * Correos automáticos del tenant a sus inquilinos (activados por defecto,
 * cada uno se puede apagar en Ajustes → Correo). Salen por el outbox de
 * comunicaciones con el remitente del tenant, quedan en /communications
 * enlazados a su factura o contrato, y nunca rompen el flujo que los origina.
 *
 * Si el tenant ya tiene una automatización activa para el mismo evento, el
 * correo por defecto no se envía (para no mandar dos).
 */
/** Qué pasó con un correo al inquilino (el preaviso SEPA lo anota en la remesa). */
export type SendOutcome =
  | { status: 'sent'; communicationId: string; recipient: string; subject: string; text: string }
  | { status: 'disabled' | 'automation' | 'no_email' | 'failed' };

/** Van al email de facturación si la empresa tiene uno. */
const BILLING_KINDS = new Set<string>([
  'invoice_issued',
  'payment_received',
  'payment_failed',
  // El preaviso de un adeudo es un aviso de cobro: a quien lleva las cuentas.
  'sepa_prenotification',
]);

@Injectable()
export class CustomerEmailsService {
  private readonly logger = new Logger(CustomerEmailsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly communications: CommunicationsService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    private readonly crypto: CryptoService,
  ) {}

  // -------------------------------------------------------------------------
  // Ajustes
  // -------------------------------------------------------------------------

  async getSettings(tenantId: string): Promise<CustomerEmailSettingsDto> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { customerEmailSettings: true },
    });
    return resolveCustomerEmailSettings(t?.customerEmailSettings);
  }

  async updateSettings(
    tenantId: string,
    userId: string,
    input: UpdateCustomerEmailSettingsInput,
  ): Promise<CustomerEmailSettingsDto> {
    const current = await this.getSettings(tenantId);
    const next: CustomerEmailSettingsDto = { ...current };
    for (const [k, v] of Object.entries(input)) {
      if (typeof v === 'boolean') next[k as CustomerEmailKind] = v;
    }
    // Solo se guardan los apagados: un tipo nuevo nace activado.
    const stored = Object.fromEntries(
      Object.entries(next)
        .filter(([, on]) => !on)
        .map(([k]) => [k, false]),
    );
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: { customerEmailSettings: stored as Prisma.InputJsonValue },
    });
    await this.audit.write({
      tenantId,
      userId,
      action: 'tenant.customer_emails.settings_changed',
      entityType: 'Tenant',
      entityId: tenantId,
      changes: input,
    });
    return next;
  }

  // -------------------------------------------------------------------------
  // Listeners
  // -------------------------------------------------------------------------

  @OnEvent(DOMAIN_EVENTS.invoice_issued, { async: true, promisify: true })
  async onInvoiceIssued(p: DomainEventPayload): Promise<void> {
    await this.safe('invoice_issued', p.tenantId, async () => {
      const inv = await this.invoice(p.tenantId, p.entityId);
      // Rectificativas (importe negativo) y facturas a 0 € no se avisan. Las de
      // suscripción (negocio propio → tenant) ya llevan el correo de la plataforma.
      if (!inv?.customerId || Number(inv.total) <= 0 || inv.platformPaymentId) return;
      // La primera de una reserva online se paga en la propia reserva y, si no
      // se paga, se anula: la factura le llega con el justificante del pago.
      if (await isPendingOnlineBookingInvoice(this.admin, p.tenantId, p.entityId, inv.contractId)) {
        return;
      }
      await this.send(p.tenantId, 'invoice_issued', 'invoice_issued', inv.customerId, {
        data: {
          kind: 'invoice_issued',
          invoiceNumber: inv.invoiceNumber,
          // Con retención de IRPF, lo que hay que pagar (total − retención).
          total: Number(inv.total) - Number(inv.withholdingAmount),
          dueDate: inv.dueDate,
          payment: await this.paymentHint(p.tenantId, inv.customerId),
          pdfUrl: this.pdfUrl(p.tenantId, p.entityId),
        },
        invoiceId: p.entityId,
        contractId: inv.contractId,
      });
    });
  }

  /** Reserva online cancelada por no pagarse a tiempo: se le avisa y se le ofrece volver. */
  @OnEvent(DOMAIN_EVENTS.booking_expired, { async: true, promisify: true })
  async onBookingExpired(p: BookingExpiredPayload): Promise<void> {
    await this.safe('booking_expired', p.tenantId, async () => {
      const [contract, tenant, voided] = await Promise.all([
        this.admin.contract.findFirst({
          where: { id: p.contractId, tenantId: p.tenantId },
          select: {
            signedAt: true,
            unit: {
              select: {
                code: true,
                unitTypeId: true,
                facility: { select: { id: true, name: true } },
              },
            },
          },
        }),
        this.admin.tenant.findUnique({
          where: { id: p.tenantId },
          select: {
            slug: true,
            customDomain: true,
            customDomainVerifiedAt: true,
            subdomainReadyAt: true,
          },
        }),
        // Factura ya numerada que se ha anulado con su rectificativa.
        this.admin.invoice.count({
          where: {
            tenantId: p.tenantId,
            contractId: p.contractId,
            kind: 'invoice',
            status: 'rectified',
          },
        }),
      ]);
      if (!contract || !tenant) return;
      await this.send(p.tenantId, 'booking_expired', null, p.customerId, {
        data: {
          kind: 'booking_expired',
          unitCode: contract.unit.code,
          facilityName: contract.unit.facility.name,
          signed: contract.signedAt !== null,
          invoiceCancelled: voided > 0,
          bookingUrl: tenantBookingUrl(
            this.config.get('WEB_BASE_URL', { infer: true }),
            await withWildcardSubdomains(this.admin, tenant),
            {
              facilityId: contract.unit.facility.id,
              unitTypeId: contract.unit.unitTypeId,
            },
          ),
        },
        contractId: p.contractId,
      });
    });
  }

  /** Traslado de trastero: su número de usuario de la puerta es otro (el PIN no cambia). */
  @OnEvent(DOMAIN_EVENTS.keypad_number_changed, { async: true, promisify: true })
  async onKeypadNumberChanged(p: KeypadNumberChangedPayload): Promise<void> {
    await this.safe('keypad_number_changed', p.tenantId, async () => {
      await this.send(p.tenantId, 'keypad_number_changed', null, p.customerId, {
        data: {
          kind: 'keypad_number_changed',
          unitCode: p.unitCode,
          numbers: p.numbers.map((n) => ({
            facilityName: n.facilityName,
            number: n.number,
            changed: n.changed,
          })),
        },
        contractId: p.contractId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(p: DomainEventPayload): Promise<void> {
    await this.safe('payment_received', p.tenantId, async () => {
      // Saldada con un abono (no con un cobro): no hay «pago recibido».
      const scopeInvoice = (p.scope as { invoice?: { compensated?: boolean } } | undefined)
        ?.invoice;
      if (scopeInvoice?.compensated) return;
      const inv = await this.invoice(p.tenantId, p.entityId);
      if (!inv?.customerId || Number(inv.total) <= 0 || inv.platformPaymentId) return;
      // Con su justificante de fianza cobrado en el mismo pago: un solo aviso
      // por el importe total pagado.
      const receipts = await this.admin.invoice.findMany({
        where: {
          tenantId: p.tenantId,
          bundledWithInvoiceId: p.entityId,
          status: 'paid',
          deletedAt: null,
        },
        select: { total: true },
      });
      const amount = receipts.reduce(
        (sum, r) => sum + Number(r.total),
        Number(inv.total) - Number(inv.withholdingAmount),
      );
      await this.send(p.tenantId, 'payment_received', 'invoice_paid', inv.customerId, {
        data: {
          kind: 'payment_received',
          invoiceNumber: inv.invoiceNumber,
          amount: Math.round(amount * 100) / 100,
          paidAt: inv.paidAt ?? new Date(),
          depositReceipt: inv.kind === 'deposit_receipt',
          ...(inv.kind === 'invoice' ? { pdfUrl: this.pdfUrl(p.tenantId, p.entityId) } : {}),
        },
        invoiceId: p.entityId,
        contractId: inv.contractId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.payment_failed, { async: true, promisify: true })
  async onPaymentFailed(p: PaymentFailedPayload): Promise<void> {
    await this.safe('payment_failed', p.tenantId, async () => {
      if (!p.customerId) return;
      const inv = await this.invoice(p.tenantId, p.invoiceId);
      // Si entretanto se pagó (p. ej. con otro método), no se avisa.
      if (!inv || inv.status === 'paid' || inv.status === 'cancelled') return;
      await this.send(p.tenantId, 'payment_failed', null, p.customerId, {
        data: {
          kind: 'payment_failed',
          invoiceNumber: inv.invoiceNumber,
          amount: p.amount,
          reason: p.reason,
        },
        invoiceId: p.invoiceId,
        contractId: inv.contractId,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_signed, { async: true, promisify: true })
  async onContractSigned(p: DomainEventPayload): Promise<void> {
    // Firmado por enlace con el primer pago por hacer: lo cuenta el correo del
    // primer pago, que sale cuando ya está preparado lo que hay que pagar.
    if ((p.scope as { awaitingFirstPayment?: unknown } | undefined)?.awaitingFirstPayment) return;
    await this.safe('contract_signed', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.entityId);
      if (!c) return;
      await this.sendContractSigned(p.tenantId, c);
    });
  }

  /**
   * Firmado por enlace: el contrato, lo que hay que pagar con su desglose, el
   * plazo y el botón para pagar (la factura se emite al cobrarse). Sin nada
   * que pagar (0 €) o sin el primer pago preparado, sale el de «contrato firmado».
   */
  @OnEvent(DOMAIN_EVENTS.first_payment_pending, { async: true, promisify: true })
  async onFirstPaymentPending(p: FirstPaymentPendingPayload): Promise<void> {
    await this.safe('first_payment_pending', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.contractId);
      if (!c) return;
      const due = c.firstPaymentDeadline
        ? await loadFirstPayment(this.admin, p.tenantId, { contractId: c.id })
        : null;
      if (due && c.firstPaymentDeadline) {
        const sent = await this.send(p.tenantId, 'first_payment_pending', null, c.customerId, {
          data: this.firstPaymentData(p.tenantId, c, due, c.firstPaymentDeadline, p.payUrl, false),
          invoiceId: due.invoiceId,
          contractId: c.id,
        });
        if (sent.status !== 'disabled') return;
      }
      await this.sendContractSigned(p.tenantId, c);
    });
  }

  /**
   * Panel: reenviar el primer pago sin emitir (desde su factura o su fianza),
   * con el detalle en PDF y un enlace nuevo para pagar (el del correo anterior
   * deja de valer). Sale aunque el aviso automático esté apagado.
   */
  async sendFirstPaymentCopy(args: {
    tenantId: string;
    invoiceId: string;
    /** Otro email; por defecto el de facturación del inquilino o el suyo. */
    email?: string;
  }): Promise<{ communicationId: string; recipient: string }> {
    const due = await loadPendingFirstPayment(this.admin, args.tenantId, args.invoiceId);
    const c = due?.contractId ? await this.contract(args.tenantId, due.contractId) : null;
    if (!due || !c) {
      throw new BadRequestException({
        code: 'nothing_to_pay',
        message: 'Este primer pago ya no tiene nada pendiente',
      });
    }
    const deadline = c.firstPaymentDeadline;
    if (!deadline || deadline.getTime() <= Date.now()) {
      throw new ConflictException({
        code: 'payment_deadline_passed',
        message:
          'El plazo para pagar ya ha vencido: amplíalo desde el contrato y avísale desde allí.',
      });
    }
    const to = await this.recipient(args.tenantId, c.customerId, true);
    const email = args.email ?? to?.email;
    if (!email) {
      throw new BadRequestException({
        code: 'customer_email_missing',
        message: 'El inquilino no tiene email: escribe a cuál enviarlo',
      });
    }
    const tenant = await this.admin.tenant.findUniqueOrThrow({
      where: { id: args.tenantId },
      select: {
        name: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        portalLogoUrl: true,
        portalBrandColor: true,
      },
    });
    const webBase = this.config.get('WEB_BASE_URL', { infer: true });
    // El enlace para pagar vale hasta el plazo (el anterior deja de valer).
    const token = await issueSigningToken(this.admin, c.id, deadline, this.crypto);
    const rendered = renderCustomerEmail(
      {
        tenantName: tenant.name,
        customerName: to?.name ?? '',
        locale: to?.locale ?? null,
        logoUrl: tenant.portalLogoUrl,
        brandColor: tenant.portalBrandColor,
        portalUrl: tenantPortalLoginUrl(webBase, tenant),
      },
      this.firstPaymentData(
        args.tenantId,
        c,
        due,
        deadline,
        tenantSignUrl(webBase, tenant, token),
        true,
      ),
    );
    const comm = await this.communications.enqueue({
      tenantId: args.tenantId,
      channel: 'email',
      recipient: email,
      subject: rendered.subject,
      bodyText: rendered.text,
      bodyHtml: rendered.html,
      customerId: c.customerId,
      invoiceId: due.invoiceId,
      contractId: c.id,
      source: 'invoice.sent',
    });
    return { communicationId: comm.id, recipient: email };
  }

  private firstPaymentData(
    tenantId: string,
    c: NonNullable<Awaited<ReturnType<CustomerEmailsService['contract']>>>,
    due: FirstPaymentDue,
    deadline: Date,
    payUrl: string,
    resent: boolean,
  ): CustomerEmailData {
    return {
      kind: 'first_payment_pending',
      contractNumber: c.contractNumber,
      unitCode: c.unit.code,
      facilityName: c.unit.facility.name,
      startDate: c.startDate,
      preOpening:
        c.preOpening && !c.preOpeningStartedAt
          ? { openingDate: c.preOpeningDateConfirmed ? c.startDate : null }
          : null,
      lines: due.lines,
      deposit: due.deposit,
      total: due.total,
      deadline,
      payUrl,
      pdfUrl: this.pdfUrl(tenantId, due.invoiceId),
      resent,
    };
  }

  private async sendContractSigned(
    tenantId: string,
    c: NonNullable<Awaited<ReturnType<CustomerEmailsService['contract']>>>,
  ): Promise<void> {
    await this.send(tenantId, 'contract_signed', 'contract_signed', c.customerId, {
      data: {
        kind: 'contract_signed',
        contractNumber: c.contractNumber,
        unitCode: c.unit.code,
        facilityName: c.unit.facility.name,
        priceMonthly: Number(c.priceMonthly),
        startDate: c.startDate,
        // Reserva antes de la apertura: empieza el día que abre el local.
        preOpening:
          c.preOpening && !c.preOpeningStartedAt
            ? { openingDate: c.preOpeningDateConfirmed ? c.startDate : null }
            : null,
        directions: c.unit.facility.directions,
      },
      contractId: c.id,
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_ending_soon, { async: true, promisify: true })
  async onContractEndingSoon(p: DomainEventPayload): Promise<void> {
    await this.safe('contract_ending_soon', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.entityId);
      if (!c?.endDate || c.status !== 'active') return;
      // Con renovación automática: aviso de que se prorroga y hasta cuándo puede irse.
      if (c.autoRenew) {
        const months = c.termMonths ?? termMonths(c.startDate, c.endDate);
        const newEnd = new Date(c.endDate);
        const day = newEnd.getUTCDate();
        newEnd.setUTCDate(1);
        newEnd.setUTCMonth(newEnd.getUTCMonth() + months);
        newEnd.setUTCDate(
          Math.min(
            day,
            new Date(Date.UTC(newEnd.getUTCFullYear(), newEnd.getUTCMonth() + 1, 0)).getUTCDate(),
          ),
        );
        await this.send(p.tenantId, 'contract_auto_renewal_notice', null, c.customerId, {
          data: {
            kind: 'contract_auto_renewal_notice',
            contractNumber: c.contractNumber,
            unitCode: c.unit.code,
            facilityName: c.unit.facility.name,
            endDate: c.endDate,
            newEndDate: newEnd,
            months,
            lastDayToCancel: new Date(
              c.endDate.getTime() - Math.max(0, c.cancellationNoticeDays) * 86_400_000,
            ),
          },
          contractId: c.id,
        });
        return;
      }
      await this.send(p.tenantId, 'contract_ending_soon', 'contract_ending_soon', c.customerId, {
        data: {
          kind: 'contract_ending_soon',
          contractNumber: c.contractNumber,
          unitCode: c.unit.code,
          facilityName: c.unit.facility.name,
          endDate: c.endDate,
        },
        contractId: c.id,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_renewed, { async: true, promisify: true })
  async onContractRenewed(p: ContractRenewedPayload): Promise<void> {
    await this.safe('contract_renewed', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.contractId);
      if (!c) return;
      await this.send(p.tenantId, 'contract_renewed', null, c.customerId, {
        data: {
          kind: 'contract_renewed',
          contractNumber: c.contractNumber,
          unitCode: c.unit.code,
          facilityName: c.unit.facility.name,
          endDate: p.newEndDate,
          newPrice: p.newPrice ?? null,
        },
        contractId: c.id,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_price_notice, { async: true, promisify: true })
  async onContractPriceNotice(p: ContractPriceNoticePayload): Promise<void> {
    await this.safe('contract_price_change', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.contractId);
      if (!c) return;
      await this.send(p.tenantId, 'contract_price_change', null, c.customerId, {
        data: {
          kind: 'contract_price_change',
          contractNumber: c.contractNumber,
          unitCode: c.unit.code,
          facilityName: c.unit.facility.name,
          monthlyWithVat: p.monthlyWithVat,
          effectiveDate: p.effectiveDate,
          canLeaveWithoutNotice: p.canLeaveWithoutNotice ?? false,
        },
        contractId: c.id,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_deposit_settled, { async: true, promisify: true })
  async onDepositSettled(p: ContractDepositSettledPayload): Promise<void> {
    await this.safe('deposit_settled', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.contractId);
      if (!c) return;
      await this.send(p.tenantId, 'deposit_settled', null, c.customerId, {
        data: {
          kind: 'deposit_settled',
          contractNumber: c.contractNumber,
          unitCode: c.unit.code,
          deposit: p.deposit,
          returned: p.returned,
          retained: p.retained,
          applied: p.applied,
          reason: p.reason,
          service: p.service ?? null,
        },
        contractId: c.id,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_move_out_requested, { async: true, promisify: true })
  async onMoveOutRequested(p: DomainEventPayload): Promise<void> {
    await this.safe('move_out_confirmed', p.tenantId, async () => {
      const c = await this.contract(p.tenantId, p.entityId);
      if (!c?.endDate) return;
      await this.send(p.tenantId, 'move_out_confirmed', null, c.customerId, {
        data: {
          kind: 'move_out_confirmed',
          contractNumber: c.contractNumber,
          unitCode: c.unit.code,
          facilityName: c.unit.facility.name,
          endDate: c.endDate,
        },
        contractId: c.id,
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.reservation_confirmed, { async: true, promisify: true })
  async onReservationConfirmed(p: DomainEventPayload): Promise<void> {
    await this.safe('reservation_held', p.tenantId, async () => {
      await this.sendReservation(p.tenantId, p.entityId, 'reservation_held');
    });
  }

  @OnEvent(DOMAIN_EVENTS.reservation_expiring, { async: true, promisify: true })
  async onReservationExpiring(p: ReservationExpiringPayload): Promise<void> {
    await this.safe('reservation_expiring', p.tenantId, async () => {
      await this.sendReservation(p.tenantId, p.reservationId, 'reservation_expiring');
    });
  }

  private async sendReservation(
    tenantId: string,
    reservationId: string,
    kind: 'reservation_held' | 'reservation_expiring',
  ): Promise<void> {
    const r = await this.admin.reservation.findFirst({
      where: { id: reservationId, tenantId },
      include: { unit: { select: { code: true, facility: { select: { name: true } } } } },
    });
    if (!r?.customerId) return;
    await this.send(
      tenantId,
      kind,
      kind === 'reservation_held' ? 'reservation_confirmed' : null,
      r.customerId,
      {
        data: {
          kind,
          unitCode: r.unit.code,
          facilityName: r.unit.facility.name,
          validUntil: r.validUntil,
          signalDue: r.depositPaid ? 0 : Number(r.depositAmount),
        },
      },
    );
  }

  @OnEvent(DOMAIN_EVENTS.incident_resolved, { async: true, promisify: true })
  async onIncidentResolved(p: CustomerNotifyPayload): Promise<void> {
    const incident = p.incident;
    if (!incident) return;
    await this.safe('incident_update', p.tenantId, async () => {
      await this.send(p.tenantId, 'incident_update', null, p.customerId, {
        data: { kind: 'incident_update', ...incident },
      });
    });
  }

  @OnEvent(DOMAIN_EVENTS.unit_request_resolved, { async: true, promisify: true })
  async onUnitRequestResolved(p: UnitRequestResolvedPayload): Promise<void> {
    await this.safe('unit_request_resolved', p.tenantId, async () => {
      await this.send(p.tenantId, 'unit_request_resolved', null, p.customerId, {
        data: {
          kind: 'unit_request_resolved',
          request: p.request,
          outcome: p.outcome,
          note: p.note,
        },
        ...(p.contractId ? { contractId: p.contractId } : {}),
      });
    });
  }

  /**
   * El equipo escribe al inquilino en «Mensajes»: copia por correo (el push solo
   * llega a quien lo activó). Como mucho una cada 15 minutos por inquilino: si
   * el equipo escribe varias frases seguidas, basta el primer aviso.
   */
  @OnEvent(DOMAIN_EVENTS.customer_message_from_staff, { async: true, promisify: true })
  async onStaffMessage(p: CustomerMessagePayload): Promise<void> {
    await this.safe('staff_message', p.tenantId, async () => {
      // Escribió por WhatsApp (en las últimas 24 h): la respuesta sale por WhatsApp.
      if (p.replyVia === 'whatsapp' && (await this.replyByWhatsapp(p))) return;
      // Escribió por email: cada respuesta sale por email (es la conversación).
      if (p.replyVia === 'email') {
        const tenant = await this.admin.tenant.findUnique({
          where: { id: p.tenantId },
          select: { name: true },
        });
        if (!tenant) return;
        const replyTo = await this.conversationReplyAddress(p.tenantId, p.customerId);
        await this.send(p.tenantId, 'staff_message', null, p.customerId, {
          data: {
            kind: 'staff_message',
            tenantName: tenant.name,
            body: p.body,
            viaEmail: replyTo !== null,
          },
          ignoreSettings: true,
          ...(replyTo ? { replyTo } : {}),
        });
        return;
      }
      // El plazo cuenta desde el último correo, no desde el último mensaje.
      const claimed = await claimAlert(
        this.admin,
        'customer_message_email',
        p.customerId,
        STAFF_MESSAGE_EMAIL_GAP_MINUTES,
      );
      if (!claimed) return;
      const tenant = await this.admin.tenant.findUnique({
        where: { id: p.tenantId },
        select: { name: true },
      });
      if (!tenant) return;
      const replyTo = await this.conversationReplyAddress(p.tenantId, p.customerId);
      await this.send(p.tenantId, 'staff_message', null, p.customerId, {
        data: {
          kind: 'staff_message',
          tenantName: tenant.name,
          body: p.body,
          viaEmail: replyTo !== null,
        },
        ...(replyTo ? { replyTo } : {}),
      });
    });
  }

  /** Dirección propia de la conversación: lo que se conteste al correo vuelve al hilo. */
  private async conversationReplyAddress(
    tenantId: string,
    customerId: string,
  ): Promise<string | null> {
    const domain = this.config.get('INBOUND_EMAIL_DOMAIN', { infer: true });
    if (!domain) return null;
    const row = await this.admin.customerConversation.upsert({
      where: { customerId },
      create: {
        customerId,
        tenantId,
        status: 'answered',
        replyToken: randomBytes(16).toString('hex'),
      },
      update: {},
    });
    const token =
      row.replyToken ??
      (
        await this.admin.customerConversation.update({
          where: { customerId },
          data: { replyToken: randomBytes(16).toString('hex') },
        })
      ).replyToken!;
    return replyAddressOf('c', token, domain);
  }

  /** Respuesta por el WhatsApp de la plataforma. `false` si no se puede (sigue el correo). */
  private async replyByWhatsapp(p: CustomerMessagePayload): Promise<boolean> {
    if (!this.communications.whatsappAvailable) return false;
    const c = await this.admin.customer.findFirst({
      where: { id: p.customerId, tenantId: p.tenantId, deletedAt: null },
      select: { phone: true },
    });
    if (!c?.phone) return false;
    await this.communications.enqueue({
      tenantId: p.tenantId,
      channel: 'whatsapp',
      recipient: c.phone,
      bodyText: p.body,
      customerId: p.customerId,
      source: 'customer_message.reply',
    });
    return true;
  }

  /** Preaviso SEPA: un correo por adeudo de la remesa, a su deudor. */
  @OnEvent(DOMAIN_EVENTS.sepa_remittance_created, { async: true, promisify: true })
  async onSepaRemittanceCreated(p: SepaRemittanceCreatedPayload): Promise<void> {
    await this.safe('sepa_prenotification', p.tenantId, async () => {
      const remittance = await this.admin.sepaRemittance.findFirst({
        where: { id: p.remittanceId, tenantId: p.tenantId },
        select: {
          collectionDate: true,
          items: {
            ...(p.itemIds ? { where: { id: { in: p.itemIds } } } : {}),
            select: {
              invoiceId: true,
              amount: true,
              invoice: { select: { invoiceNumber: true, contractId: true } },
              mandate: { select: { customerId: true, reference: true, ibanLast4: true } },
            },
          },
        },
      });
      const settings = await this.admin.sepaSettings.findUnique({
        where: { tenantId: p.tenantId },
        select: { creditorName: true, creditorId: true },
      });
      if (!remittance || !settings) return;
      // Un solo preaviso por inquilino (y mandato): con varias facturas en la
      // misma remesa, un correo con todos sus cargos.
      const groups = new Map<string, typeof remittance.items>();
      for (const item of remittance.items) {
        const k = `${item.mandate.customerId}:${item.mandate.reference}`;
        groups.set(k, [...(groups.get(k) ?? []), item]);
      }
      for (const items of groups.values()) {
        const first = items[0]!;
        // La remesa guarda el importe en céntimos.
        const totalCents = items.reduce((s, i) => s + Number(i.amount), 0);
        let outcome: SendOutcome;
        try {
          outcome = await this.send(
            p.tenantId,
            'sepa_prenotification',
            null,
            first.mandate.customerId,
            {
              data: {
                kind: 'sepa_prenotification',
                invoiceNumber: first.invoice.invoiceNumber,
                amount: totalCents / 100,
                collectionDate: remittance.collectionDate,
                ibanLast4: first.mandate.ibanLast4,
                mandateReference: first.mandate.reference,
                creditorName: settings.creditorName,
                creditorId: settings.creditorId,
                ...(items.length > 1
                  ? {
                      invoices: items.map((i) => ({
                        number: i.invoice.invoiceNumber,
                        amount: Number(i.amount) / 100,
                      })),
                    }
                  : {}),
              },
              invoiceId: first.invoiceId,
              contractId: first.invoice.contractId,
            },
          );
        } catch (err) {
          this.logger.warn(
            `[customer-email sepa_prenotification] tenant=${p.tenantId}: ${err instanceof Error ? err.message : err}`,
          );
          outcome = { status: 'failed' };
        }
        for (const item of items) {
          await this.recordPrenotice(p.tenantId, p.remittanceId, item.invoiceId, outcome);
        }
      }
    });
  }

  /**
   * Constancia del preaviso en el adeudo de la remesa (dura lo que la remesa,
   * no lo que el correo en Comunicaciones): prueba ante una devolución.
   */
  private async recordPrenotice(
    tenantId: string,
    remittanceId: string,
    invoiceId: string,
    outcome: SendOutcome,
  ): Promise<void> {
    await this.admin.sepaRemittanceItem.updateMany({
      // Solo el adeudo de ESTA remesa: la constancia de una remesa anterior de
      // la misma factura (devuelta o rechazada) no se pisa.
      where: { tenantId, remittanceId, invoiceId },
      data:
        outcome.status === 'sent'
          ? {
              prenoticeStatus: 'sent',
              prenoticeAt: new Date(),
              prenoticeRecipient: outcome.recipient,
              prenoticeSubject: outcome.subject,
              prenoticeText: outcome.text,
              prenoticeCommunicationId: outcome.communicationId,
            }
          : { prenoticeStatus: outcome.status, prenoticeAt: new Date() },
    });
  }

  // -------------------------------------------------------------------------
  // Internos
  // -------------------------------------------------------------------------

  /**
   * Preaviso de una subida de cuota (o su anulación). Es un aviso que exige el
   * contrato: sale aunque los correos automáticos estén apagados.
   */
  /** Cómo le llegaría el aviso de subida a un inquilino (sin enviarlo). */
  async previewRentIncreaseNotice(args: {
    tenantId: string;
    customerId: string | null;
    locale: 'es' | 'en';
    data: Extract<CustomerEmailData, { kind: 'rent_increase_notice' }>;
  }): Promise<{ subject: string; text: string; html: string }> {
    const tenant = await this.admin.tenant.findUniqueOrThrow({
      where: { id: args.tenantId },
      select: {
        name: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        portalLogoUrl: true,
        portalBrandColor: true,
      },
    });
    const recipient = args.customerId ? await this.recipient(args.tenantId, args.customerId) : null;
    const email = renderCustomerEmail(
      {
        tenantName: tenant.name,
        customerName: recipient?.name ?? (args.locale === 'en' ? 'Alex' : 'Lucía'),
        locale: args.locale,
        logoUrl: tenant.portalLogoUrl,
        brandColor: tenant.portalBrandColor,
        portalUrl: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
      },
      args.data,
    );
    return { subject: email.subject, text: email.text, html: email.html };
  }

  async sendRentIncreaseMail(args: {
    tenantId: string;
    customerId: string;
    contractId: string;
    data: Extract<
      CustomerEmailData,
      { kind: 'rent_increase_notice' } | { kind: 'rent_increase_cancelled' }
    >;
  }): Promise<SendOutcome> {
    try {
      return await this.send(args.tenantId, args.data.kind, null, args.customerId, {
        data: args.data,
        contractId: args.contractId,
        ignoreSettings: true,
      });
    } catch (err) {
      this.logger.warn(
        `[customer-emails] ${args.data.kind} contrato ${args.contractId}: ${(err as Error).message}`,
      );
      return { status: 'failed' };
    }
  }

  private async send(
    tenantId: string,
    kind: CustomerEmailKind | 'rent_increase_notice' | 'rent_increase_cancelled',
    /** Disparador de automatizaciones equivalente (para no duplicar), si lo hay. */
    trigger: AutomationTriggerValue | null,
    customerId: string,
    args: {
      data: CustomerEmailData;
      invoiceId?: string;
      contractId?: string | null;
      /** La respuesta a quien escribió por email sale aunque las copias estén apagadas. */
      ignoreSettings?: boolean;
      /** Lo que se conteste a este correo vuelve a la conversación. */
      replyTo?: string;
    },
  ): Promise<SendOutcome> {
    const settings = await this.getSettings(tenantId);
    if (!(settings as Record<string, boolean>)[kind] && !args.ignoreSettings) {
      return { status: 'disabled' };
    }
    if (trigger && (await this.hasActiveAutomation(tenantId, trigger))) {
      return { status: 'automation' };
    }

    const recipient = await this.recipient(tenantId, customerId, BILLING_KINDS.has(kind));
    if (!recipient) return { status: 'no_email' };
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        name: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        portalLogoUrl: true,
        portalBrandColor: true,
      },
    });
    if (!tenant) return { status: 'failed' };

    const email = renderCustomerEmail(
      {
        tenantName: tenant.name,
        customerName: recipient.name,
        locale: recipient.locale,
        logoUrl: tenant.portalLogoUrl,
        brandColor: tenant.portalBrandColor,
        portalUrl: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
      },
      args.data,
    );
    const comm = await this.communications.enqueue({
      tenantId,
      channel: 'email',
      recipient: recipient.email,
      subject: email.subject,
      bodyText: email.text,
      bodyHtml: email.html,
      customerId,
      ...(args.invoiceId ? { invoiceId: args.invoiceId } : {}),
      ...(args.contractId ? { contractId: args.contractId } : {}),
      source: `customer_email.${kind}`,
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
    });
    return {
      status: 'sent',
      communicationId: comm.id,
      recipient: recipient.email,
      subject: email.subject,
      text: email.text,
    };
  }

  private async hasActiveAutomation(
    tenantId: string,
    trigger: AutomationTriggerValue,
  ): Promise<boolean> {
    const rules = await this.admin.automationRule.count({
      where: { tenantId, trigger, isActive: true, actionType: 'send_email' },
    });
    // Las reglas solo se ejecutan con la funcionalidad en el plan.
    return rules > 0 && (await tenantHasFeature(this.admin, tenantId, 'automations'));
  }

  /**
   * Copia de una factura que el equipo envía a mano (o reenvía) desde su ficha.
   * Sale aunque los correos automáticos de facturas estén apagados.
   */
  async sendInvoiceCopy(args: {
    tenantId: string;
    invoiceId: string;
    /** Otro email; por defecto el de facturación del inquilino o el suyo. */
    email?: string;
  }): Promise<{ communicationId: string; recipient: string }> {
    // La fianza que va con una factura aún por pagar: se manda la factura, que
    // las cobra juntas (un solo correo y un solo pago).
    const invoiceId = await paymentHeadId(this.admin, args.tenantId, args.invoiceId);
    const inv = await this.admin.invoice.findFirst({
      where: { id: invoiceId, tenantId: args.tenantId, deletedAt: null },
      select: {
        customerId: true,
        invoiceNumber: true,
        status: true,
        total: true,
        withholdingAmount: true,
        dueDate: true,
        paidAt: true,
        contractId: true,
        kind: true,
        amountPaid: true,
        dunningPaused: true,
        legacyNumber: true,
        legacyIssueDate: true,
        legacySource: true,
        bundledReceipts: {
          where: { status: { in: ['issued', 'overdue'] }, deletedAt: null },
          select: { invoiceNumber: true, total: true, amountPaid: true },
        },
      },
    });
    if (!inv?.customerId) {
      throw new BadRequestException({
        code: 'customer_email_missing',
        message: 'La factura no tiene un cliente al que enviarla',
      });
    }
    const customer = await this.admin.customer.findFirst({
      where: { id: inv.customerId, tenantId: args.tenantId },
      select: {
        email: true,
        billingEmail: true,
        firstName: true,
        companyName: true,
        customerType: true,
        locale: true,
      },
    });
    const email = args.email ?? customer?.billingEmail ?? customer?.email;
    if (!email) {
      throw new BadRequestException({
        code: 'customer_email_missing',
        message: 'El inquilino no tiene email: escribe a cuál enviarla',
      });
    }
    const tenant = await this.admin.tenant.findUniqueOrThrow({
      where: { id: args.tenantId },
      select: {
        name: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        portalLogoUrl: true,
        portalBrandColor: true,
      },
    });
    const paid = inv.status === 'paid';
    const pending = inv.status === 'issued' || inv.status === 'overdue';
    const rendered = renderCustomerEmail(
      {
        tenantName: tenant.name,
        customerName:
          (customer?.customerType === 'business' ? customer.companyName : customer?.firstName) ??
          '',
        locale: customer?.locale ?? null,
        logoUrl: tenant.portalLogoUrl,
        brandColor: tenant.portalBrandColor,
        portalUrl: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
      },
      inv.kind === 'legacy_balance'
        ? {
            // Saldo del sistema anterior: recibo de lo pendiente, no una factura.
            kind: 'legacy_balance_copy',
            legacyNumber: inv.legacyNumber,
            source: inv.legacySource,
            legacyIssueDate: inv.legacyIssueDate,
            pending: pending ? Math.max(0, Number(inv.total) - Number(inv.amountPaid)) : 0,
            dueDate: pending ? inv.dueDate : null,
            paidAt: paid ? (inv.paidAt ?? null) : null,
            payment: pending
              ? await this.legacyPaymentHint(args.tenantId, inv.customerId, inv.dunningPaused)
              : null,
            pdfUrl: this.pdfUrl(args.tenantId, invoiceId),
          }
        : {
            kind: 'invoice_copy',
            invoiceNumber: inv.invoiceNumber,
            total: Number(inv.total) - Number(inv.withholdingAmount),
            dueDate: pending ? inv.dueDate : null,
            paidAt: paid ? (inv.paidAt ?? null) : null,
            payment: pending ? await this.paymentHint(args.tenantId, inv.customerId) : null,
            pdfUrl: this.pdfUrl(args.tenantId, invoiceId),
            deposit: pending ? bundledDeposit(inv.bundledReceipts) : null,
          },
    );
    const comm = await this.communications.enqueue({
      tenantId: args.tenantId,
      channel: 'email',
      recipient: email,
      subject: rendered.subject,
      bodyText: rendered.text,
      bodyHtml: rendered.html,
      customerId: inv.customerId,
      invoiceId,
      ...(inv.contractId ? { contractId: inv.contractId } : {}),
      source: inv.kind === 'legacy_balance' ? 'legacy_balance.sent' : 'invoice.sent',
    });
    return { communicationId: comm.id, recipient: email };
  }

  private async recipient(
    tenantId: string,
    customerId: string,
    billing = false,
  ): Promise<Recipient | null> {
    const c = await this.admin.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
      select: {
        email: true,
        billingEmail: true,
        firstName: true,
        companyName: true,
        customerType: true,
        locale: true,
        ownerId: true,
        platformTenantId: true,
      },
    });
    // El cliente de un propietario (facturas de honorarios del plan
    // Administrador) no es un inquilino: sus avisos van con la liquidación.
    // Tampoco el tenant-cliente del negocio propio (sus facturas de suscripción
    // ya le llegan por su lado).
    if (c?.ownerId || c?.platformTenantId) return null;
    const email = (billing ? c?.billingEmail : null) ?? c?.email;
    if (!c || !email) return null;
    const name = (c.customerType === 'business' ? c.companyName : c.firstName) ?? '';
    return { customerId, email, name, locale: c.locale };
  }

  /**
   * Cómo se pagará: cobro automático al emitir (si el tenant lo tiene y el
   * inquilino tiene tarjeta o domiciliación por pasarela), remesa SEPA (mandato
   * activo) o a mano (área de clientes + IBAN para transferencias si lo hay).
   */
  private paymentHint(tenantId: string, customerId: string): Promise<InvoicePaymentHint> {
    return loadInvoicePaymentHint(this.admin, tenantId, customerId);
  }

  /**
   * Forma de pago de un saldo anterior: nace sin cobros automáticos, así que no
   * se promete un cargo en la tarjeta; sí la remesa SEPA (los saldos se
   * domicilian, salvo con la reclamación pausada) o pagar desde el área de
   * clientes / por transferencia.
   */
  private async legacyPaymentHint(
    tenantId: string,
    customerId: string,
    paused: boolean,
  ): Promise<InvoicePaymentHint> {
    if (!paused) {
      const hint = await this.paymentHint(tenantId, customerId);
      if (hint.via !== 'auto_card' && hint.via !== 'auto_debit') return hint;
    }
    return manualPaymentHint(this.admin, tenantId);
  }

  /** Descarga de la factura sin iniciar sesión (enlace firmado). */
  private pdfUrl(tenantId: string, invoiceId: string): string {
    return invoiceDownloadUrl(
      this.config.get('API_BASE_URL', { infer: true }),
      invoiceDownloadKey(linkSecrets(this.config)),
      tenantId,
      invoiceId,
    );
  }

  private invoice(tenantId: string, invoiceId: string) {
    return this.admin.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      select: {
        status: true,
        kind: true,
        invoiceNumber: true,
        total: true,
        withholdingAmount: true,
        dueDate: true,
        paidAt: true,
        customerId: true,
        contractId: true,
        platformPaymentId: true,
      },
    });
  }

  private contract(tenantId: string, contractId: string) {
    return this.admin.contract.findFirst({
      where: { id: contractId, tenantId, deletedAt: null },
      select: {
        id: true,
        customerId: true,
        contractNumber: true,
        status: true,
        autoRenew: true,
        priceMonthly: true,
        startDate: true,
        endDate: true,
        termMonths: true,
        cancellationNoticeDays: true,
        preOpening: true,
        preOpeningDateConfirmed: true,
        preOpeningStartedAt: true,
        firstPaymentDeadline: true,
        unit: {
          select: { code: true, facility: { select: { name: true, directions: true } } },
        },
      },
    });
  }

  /** Un fallo al avisar nunca rompe la factura, el pago o el contrato. */
  private async safe(kind: CustomerEmailKind, tenantId: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err) {
      this.logger.warn(
        `[customer-email ${kind}] tenant=${tenantId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
}

/** La fianza pendiente que va con una factura (número y lo que falta), o null. */
function bundledDeposit(
  receipts: { invoiceNumber: string; total: unknown; amountPaid: unknown }[],
): { number: string; amount: number } | null {
  const pending = receipts
    .map((r) => ({
      number: r.invoiceNumber,
      cents: Math.round(Number(r.total) * 100) - Math.round(Number(r.amountPaid) * 100),
    }))
    .filter((r) => r.cents > 0);
  if (pending.length === 0) return null;
  return {
    number: pending.map((r) => r.number).join(', '),
    amount: pending.reduce((s, r) => s + r.cents, 0) / 100,
  };
}
