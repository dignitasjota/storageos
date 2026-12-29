import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { verify as argonVerify } from '@node-rs/argon2';
import {
  buildFirstPaymentQuote,
  firstMonthCents,
  firstMonthPlan,
  rentTax,
  type FirstPaymentMonths,
  type FirstPaymentQuoteDto,
  needsImmediateStartRequest,
  withdrawalDeadline,
  PORTAL_BOOKING_MAX_DAYS_AHEAD,
  NON_CASH_PAYMENT_METHODS,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { todayInTimezone } from '../../common/format';
import { tenantServerConversionActive } from '../../common/ga4-server-conversion';
import {
  BOOKING_HOLD_HOURS,
  isSelfService,
  SELF_SERVICE_EVENTS,
} from '../../common/online-booking';
import { paymentDeadlineMax } from '../../common/payment-deadline';
import { invoiceInActivePlan, planInstallmentDue } from '../../common/payment-plan-guard';
import { isPendingPreOpening, preOpeningDto } from '../../common/pre-opening';
import { NO_PAYMENT_IN_FLIGHT, PAYABLE_INVOICE_WHERE } from '../../common/sepa-remittance-guard';
import { issueSigningToken } from '../../common/signing-link';
import { unitHeldByOther } from '../../common/unit-holds';
import { publicGa4Id } from '../../common/web-analytics';
import {
  DOMAIN_EVENTS,
  type BookingExpiredPayload,
  type FirstPaymentPendingPayload,
  type BookingCreatedPayload,
  type StaffNoticePayload,
} from '../automations/domain-events';
import { FirstInvoiceService } from '../billing/first-invoice.service';
import { InvoicesService } from '../billing/invoices.service';
import { CommunicationsService } from '../communications/communications.service';
import { composeContractTerms, termsHash } from '../contracts/contract-terms';
import { ContractsService } from '../contracts/contracts.service';
import { CouponsService } from '../coupons/coupons.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { GeneralTermsService } from '../landing/general-terms.service';
import { toActiveUnitOffer } from '../promotions/promotions.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { Prisma } from '@storageos/database';
import type {
  BulkSignatureResultDto,
  ContractSignViewDto,
  ContractSignatureDto,
  ContractSigningRecordDto,
  GeneralTermsToAcceptDto,
  PortalPendingSignatureDto,
  PortalSignLinkDto,
  SignPaymentSessionDto,
  PublicSignSubmitInput,
  RequestSignatureResultDto,
  SignResultDto,
} from '@storageos/shared';

const SIGNING_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PORTAL_TOKEN_TTL_SECONDS = 3600;
/** Plazo para pagar la 1ª factura de un booking self-service antes de cancelarlo. */

function displayName(c: {
  customerType: string;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}): string {
  if (c.customerType === 'business') return c.companyName ?? 'Empresa';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
}

@Injectable()
export class SignaturesService {
  private readonly logger = new Logger(SignaturesService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly contracts: ContractsService,
    private readonly communications: CommunicationsService,
    private readonly invoices: InvoicesService,
    private readonly firstInvoice: FirstInvoiceService,
    private readonly coupons: CouponsService,
    private readonly config: ConfigService<Env, true>,
    private readonly jwt: JwtService,
    private readonly generalTerms: GeneralTermsService,
    private readonly events: EventEmitter2,
    private readonly crypto: CryptoService,
  ) {}

  /**
   * Secret del JWT del portal: dedicado (`PORTAL_JWT_SECRET`) si está definido,
   * con fallback a `JWT_2FA_PENDING_SECRET` por compatibilidad (auditoría
   * 2026-07: no mezclar propósitos de secrets). Cambiarlo invalida las
   * sesiones de portal vivas (48 h), no los magic links pendientes.
   */
  private portalSecret(): string {
    return (
      // `||`: si la variable llega vacía, `ConfigService` la devuelve vacía.
      this.config.get('PORTAL_JWT_SECRET', { infer: true }) ||
      this.config.get('JWT_2FA_PENDING_SECRET', { infer: true })
    );
  }

  /**
   * Genera un token de firma para un contrato draft y lo persiste (hash).
   * Devuelve el token en claro (solo aquí) y su expiración.
   */
  async generateSigningToken(contractId: string): Promise<{ token: string; expiresAt: Date }> {
    const expiresAt = new Date(Date.now() + SIGNING_TOKEN_TTL_MS);
    // Con la copia cifrada: un recordatorio reenvía este mismo enlace.
    const token = await issueSigningToken(this.admin, contractId, expiresAt, this.crypto);
    return { token, expiresAt };
  }

  /**
   * Enlace de firma para un recordatorio: el vigente si aún le queda margen
   * (el inquilino puede tenerlo ya, en el chat o en el correo de la reserva, y
   * generar otro lo anularía) y uno nuevo si no.
   */
  async currentOrNewSigningToken(
    tenantId: string,
    contractId: string,
    minValidMs = 6 * 3_600_000,
  ): Promise<{ token: string; expiresAt: Date }> {
    const c = await this.admin.forTenant(tenantId).contract.findUnique({
      where: { id: contractId },
      select: { signingTokenHash: true, signingTokenExpiresAt: true, signingTokenEncrypted: true },
    });
    if (
      c?.signingTokenHash &&
      c.signingTokenEncrypted &&
      c.signingTokenExpiresAt &&
      c.signingTokenExpiresAt.getTime() - Date.now() >= minValidMs
    ) {
      try {
        const secret = this.crypto.decryptString(c.signingTokenEncrypted, contractId);
        // Solo si es el enlace vigente (otro camino pudo emitir uno nuevo después).
        if (await argonVerify(c.signingTokenHash, secret)) {
          return { token: `${contractId}.${secret}`, expiresAt: c.signingTokenExpiresAt };
        }
      } catch {
        // Clave maestra cambiada o copia dañada: se genera uno nuevo.
      }
    }
    return this.generateSigningToken(contractId);
  }

  /**
   * Área de clientes: contratos del inquilino que esperan su firma. Solo los
   * que ya se le enviaron para firmar (enlace o reserva online): un borrador
   * que el equipo aún prepara no se enseña.
   */
  async pendingForCustomer(
    tenantId: string,
    customerId: string,
  ): Promise<PortalPendingSignatureDto[]> {
    const rows = await this.admin.contract.findMany({
      where: {
        OR: [
          {
            tenantId,
            customerId,
            deletedAt: null,
            status: 'draft',
            signingTokenHash: { not: null },
          },
          // Reservas suyas ya firmadas que aún no ha pagado.
          { ...ownUnpaidBookingWhere(tenantId, customerId), status: 'active' },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        events: SELF_SERVICE_EVENTS,
        contractNumber: true,
        startDate: true,
        priceMonthly: true,
        discountAmount: true,
        firstPaymentDeadline: true,
        unit: {
          select: {
            code: true,
            facility: { select: { name: true } },
            unitType: { select: { propertyKind: true } },
          },
        },
      },
    });
    return rows.map((r) => {
      const net = Math.max(0, Number(r.priceMonthly) - Number(r.discountAmount ?? 0));
      const { taxRate } = rentTax(r.unit.unitType?.propertyKind);
      return {
        id: r.id,
        contractNumber: r.contractNumber,
        unitCode: r.unit.code,
        facilityName: r.unit.facility.name,
        startDate: r.startDate.toISOString().slice(0, 10),
        priceMonthlyWithVat: Math.round(net * (100 + taxRate)) / 100,
        holdUntil: r.firstPaymentDeadline?.toISOString() ?? null,
        cancellable: r.firstPaymentDeadline !== null && r.events.length > 0,
        signed: r.status !== 'draft',
      };
    });
  }

  /**
   * Área de clientes: enlace de firma nuevo para un contrato suyo pendiente (el
   * del correo puede haber caducado o haberse sustituido por otro).
   */
  async signLinkForCustomer(
    tenantId: string,
    customerId: string,
    contractId: string,
  ): Promise<PortalSignLinkDto> {
    const contract = await this.admin.contract.findFirst({
      where: { id: contractId, tenantId, customerId, deletedAt: null },
      select: { status: true, signingTokenHash: true },
    });
    if (!contract || (contract.status === 'draft' && !contract.signingTokenHash)) {
      throw new NotFoundException({
        code: 'contract_not_found',
        message: 'Contrato no encontrado',
      });
    }
    if (contract.status !== 'draft') {
      throw new ConflictException({
        code: 'contract_not_signable',
        message: 'Este contrato ya está firmado o se ha cancelado.',
      });
    }
    const { token } = await this.generateSigningToken(contractId);
    return { token };
  }

  /** Staff: solicita la firma remota de un contrato draft y envía el enlace. */
  async requestSignature(
    tenantId: string,
    contractId: string,
    opts: { selfServiceBooking?: boolean; facilityScope?: string[] | null } = {},
  ): Promise<RequestSignatureResultDto> {
    if (opts.facilityScope !== undefined) {
      await this.contracts.detail(tenantId, contractId, opts.facilityScope);
    }
    const { signingUrl, expiresAt, emailed } = await this.sendSigningLink(tenantId, contractId, {
      selfServiceBooking: opts.selfServiceBooking ?? false,
    });
    return { signingUrl, expiresAt, emailed };
  }

  /**
   * Genera el enlace de firma y lo envía por correo al inquilino. Devuelve
   * también el token (la reserva online lo usa para seguir en la misma
   * pantalla). Con `bestEffortEmail`, un fallo al encolar el correo no rompe.
   */
  /** Cada borrador va por separado: uno que falla no impide los demás. */
  async bulkRequestSignature(
    tenantId: string,
    contractIds: string[],
    facilityScope: string[] | null,
  ): Promise<BulkSignatureResultDto> {
    const failed: BulkSignatureResultDto['failed'] = [];
    let sent = 0;
    for (const contractId of contractIds) {
      try {
        const res = await this.requestSignature(tenantId, contractId, { facilityScope });
        if (res.emailed) {
          sent += 1;
        } else {
          failed.push({ contractId, contractNumber: null, reason: 'El inquilino no tiene email' });
        }
      } catch (err) {
        failed.push({
          contractId,
          contractNumber: null,
          reason: err instanceof Error ? err.message : 'No se pudo enviar',
        });
      }
    }
    return { sent, failed };
  }

  async sendSigningLink(
    tenantId: string,
    contractId: string,
    opts: { selfServiceBooking?: boolean; bestEffortEmail?: boolean } = {},
  ): Promise<RequestSignatureResultDto & { token: string }> {
    const contract = await this.admin.contract.findFirst({
      where: { id: contractId, tenantId, deletedAt: null },
      include: { customer: { select: { email: true } } },
    });
    if (!contract) {
      throw new NotFoundException({
        code: 'contract_not_found',
        message: 'Contrato no encontrado',
      });
    }
    if (contract.status !== 'draft') {
      throw new NotFoundException({
        code: 'contract_not_signable',
        message: 'Solo se puede solicitar firma de contratos en borrador',
      });
    }
    const { token, expiresAt } = await this.generateSigningToken(contractId);
    // Con dominio propio verificado, el enlace va bajo la web del tenant
    // (el proxy de dominio propio deja pasar /sign), no bajo la plataforma.
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    const signingUrl = `${await this.signBaseUrl(tenantId)}/sign/${token}`;

    let emailed = false;
    const email = contract.customer.email;
    if (email) {
      const tenantName = tenant?.name ?? '';
      const until = expiresAt.toISOString().slice(0, 10);
      // Reserva online hecha con el email de un inquilino que ya existe: el
      // enlace solo le llega a él. Si no la hizo él, el trastero se libera solo.
      const notMe = opts.selfServiceBooking
        ? 'Si no has hecho tú esta reserva, ignora este correo: el trastero se liberará solo en 72 horas.'
        : null;
      const enqueue = this.communications.enqueue({
        tenantId,
        channel: 'email',
        recipient: email,
        subject: tenantName
          ? `Firma tu contrato de alquiler con ${tenantName}`
          : 'Firma tu contrato de alquiler',
        bodyText: `Hola,\n\nYa puedes revisar y firmar tu contrato de alquiler de trastero en el siguiente enlace:\n\n${signingUrl}\n\nEl enlace caduca el ${until}.${notMe ? `\n\n${notMe}` : ''}${tenantName ? `\n\nUn saludo,\n${tenantName}` : ''}`,
        bodyHtml: `<p>Hola,</p><p>Ya puedes revisar y firmar tu contrato de alquiler de trastero:</p><p><a href="${signingUrl}" style="display:inline-block;background:#111;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none">Revisar y firmar</a></p><p style="font-size:12px;color:#888">El enlace caduca el ${until}.</p>${notMe ? `<p style="font-size:12px;color:#888">${escapeHtml(notMe)}</p>` : ''}${tenantName ? `<p>Un saludo,<br>${escapeHtml(tenantName)}</p>` : ''}`,
        source: opts.selfServiceBooking ? 'booking.signing_link' : 'contract.request_signature',
        customerId: contract.customerId,
        contractId,
      });
      if (opts.bestEffortEmail) {
        emailed = await enqueue.then(
          () => true,
          (err: unknown) => {
            this.logger.warn(
              `[signing] no se pudo enviar el enlace del contrato ${contractId}: ${(err as Error).message}`,
            );
            return false;
          },
        );
      } else {
        await enqueue;
        emailed = true;
      }
    }
    return { signingUrl, expiresAt: expiresAt.toISOString(), emailed, token };
  }

  /**
   * Reserva online: antes de firmar, el inquilino decide si la fianza va con el
   * pago online o la paga en el local. Se elige aquí, no tras firmar, para que
   * el texto firmado y el primer pago digan ya lo mismo.
   */
  async setDepositMethodViaToken(
    token: string,
    method: 'online' | 'cash',
  ): Promise<ContractSignViewDto> {
    const contract = await this.resolveToken(token);
    const tenant = await this.admin.tenant.findUnique({
      where: { id: contract.tenantId },
      select: { offlineCashEnabled: true },
    });
    if (!canChooseDepositAtFacility(contract, !!tenant?.offlineCashEnabled)) {
      throw new BadRequestException({
        code: 'deposit_method_not_available',
        message: 'Esta reserva no permite cambiar dónde se paga la fianza',
      });
    }
    // Condicionado a borrador: una firma a la vez no se queda con otro texto.
    await this.admin.forTenant(contract.tenantId).contract.updateMany({
      where: { id: contract.id, status: 'draft' },
      data: { depositPaymentMethod: method },
    });
    return this.getSignView(token);
  }

  /** Público: vista del contrato a firmar (resuelta por token). */
  async getSignView(token: string): Promise<ContractSignViewDto> {
    const contract = await this.resolveToken(token);
    const customerName = displayName(contract.customer);
    const tenant = await this.admin.tenant.findUnique({
      where: { id: contract.tenantId },
      select: {
        name: true,
        slug: true,
        portalBrandColor: true,
        portalLogoUrl: true,
        googleAnalyticsId: true,
        ga4ApiSecretEncrypted: true,
        webAnalyticsEnabled: true,
        webEcommerceEnabled: true,
        offlineCashEnabled: true,
      },
    });
    const propertyKind = contract.unit.unitType?.propertyKind ?? 'storage';
    // Firmado: el texto congelado. Borrador: el mismo que se congelará al firmar.
    const withdrawal = this.withdrawalFor(contract);
    const termsText =
      contract.signedTermsText ??
      (
        await composeContractTerms(this.admin, contract.tenantId, contract.id, {
          withdrawalForm: withdrawal.applies,
        })
      ).text;
    const signed = contract.status !== 'draft';
    return {
      isTest: contract.customer.isTest,
      contractNumber: contract.contractNumber,
      customerName,
      unitCode: contract.unit.code,
      facilityName: contract.unit.facility.name,
      priceMonthly: Number(contract.priceMonthly),
      depositAmount: Number(contract.depositAmount),
      depositPaymentMethod: contract.depositPaymentMethod === 'cash' ? 'cash' : 'online',
      canChooseDepositAtFacility: canChooseDepositAtFacility(
        contract,
        !!tenant?.offlineCashEnabled,
      ),
      billingCycle: contract.billingCycle,
      startDate: contract.startDate.toISOString().slice(0, 10),
      termsText,
      termsHash: termsHash(termsText),
      alreadySigned: signed,
      signedAt: contract.signedAt?.toISOString() ?? null,
      paymentPending: signed && (await this.firstPaymentPending(contract)),
      tenantName: tenant?.name ?? '',
      tenantSlug: tenant?.slug ?? '',
      brandColor: tenant?.portalBrandColor ?? null,
      logoUrl: tenant?.portalLogoUrl ?? null,
      googleAnalyticsId: tenant ? publicGa4Id(tenant) : null,
      serverConversion: tenant
        ? await tenantServerConversionActive(this.admin, { id: contract.tenantId, ...tenant })
        : false,
      firstPayment: await this.firstPaymentOf(contract.id, propertyKind),
      generalTerms: await this.generalTerms.toAccept(contract.tenantId, contract.id),
      preOpening: preOpeningDto(contract),
      withdrawal,
    };
  }

  /**
   * Desistimiento de una firma por enlace (contrato a distancia): lo tiene un
   * particular en un trastero (la ley excluye el alquiler de vivienda, art. 93
   * TRLGDCU). Si el alquiler empieza dentro del plazo, para empezar ya hay que
   * pedirlo expresamente (art. 98.8). Una reserva antes de la apertura empieza
   * el día que abra el local: se cancela como reserva, sin casilla.
   */
  private withdrawalFor(contract: {
    status: string;
    startDate: Date;
    withdrawalDeadline: Date | null;
    preOpening: boolean;
    preOpeningStartedAt: Date | null;
    customer: { customerType: string };
    unit: {
      facility: { timezone: string };
      unitType: { propertyKind: string } | null;
    };
  }): ContractSignViewDto['withdrawal'] {
    const consumer =
      contract.customer.customerType !== 'business' &&
      (contract.unit.unitType?.propertyKind ?? 'storage') !== 'housing';
    if (!consumer) return { applies: false, deadline: null, immediateStartRequired: false };
    if (contract.status !== 'draft') {
      const deadline = contract.withdrawalDeadline?.toISOString().slice(0, 10) ?? null;
      return { applies: !!deadline, deadline, immediateStartRequired: false };
    }
    const signedOn = todayInTimezone(contract.unit.facility.timezone).toISOString().slice(0, 10);
    return {
      applies: true,
      deadline: withdrawalDeadline(signedOn),
      immediateStartRequired:
        !isPendingPreOpening(contract) &&
        needsImmediateStartRequest({
          startDate: contract.startDate.toISOString().slice(0, 10),
          signedOn,
        }),
    };
  }

  /** Contrato firmado y vigente con una factura suya aún por pagar. */
  private async firstPaymentPending(contract: {
    id: string;
    tenantId: string;
    status: string;
  }): Promise<boolean> {
    if (contract.status !== 'active' && contract.status !== 'ending') return false;
    const unpaid = await this.admin.invoice.count({
      where: {
        tenantId: contract.tenantId,
        contractId: contract.id,
        kind: 'invoice',
        ...PAYABLE_INVOICE_WHERE,
        deletedAt: null,
      },
    });
    return unpaid > 0;
  }

  /**
   * Público: el inquilino vuelve al enlace de firma de un contrato ya firmado
   * para pagar la 1ª factura (cerró la pestaña antes de pagar). Solo mientras
   * haya algo por pagar y el enlace no haya caducado.
   */
  async paymentSession(token: string): Promise<SignPaymentSessionDto> {
    const contract = await this.resolveToken(token);
    if (contract.status === 'draft' || !(await this.firstPaymentPending(contract))) {
      throw new ConflictException({
        code: 'nothing_to_pay',
        message: 'Este contrato no tiene ningún pago pendiente',
      });
    }
    if (!(await this.generalTerms.isAccepted(contract.tenantId, contract.id))) {
      throw new ConflictException({
        code: 'general_terms_required',
        message: 'Debes aceptar las condiciones generales de contratación antes de pagar',
      });
    }
    return { portalToken: await this.mintPortalToken(contract.tenantId, contract.customerId) };
  }

  /** Público: acepta las condiciones generales (contrato firmado, antes de pagar). */
  async acceptGeneralTermsViaToken(
    token: string,
    hash: string,
    meta: RequestMeta,
  ): Promise<GeneralTermsToAcceptDto> {
    const contract = await this.resolveToken(token);
    if (contract.status === 'draft') {
      throw new ConflictException({
        code: 'contract_not_signed',
        message: 'Firma el contrato para aceptar las condiciones',
      });
    }
    await this.acceptGeneralTerms(contract, hash, meta);
    return this.generalTerms.toAccept(contract.tenantId, contract.id);
  }

  /** Guarda la aceptación (una vez por contrato). */
  private async acceptGeneralTerms(
    contract: { id: string; tenantId: string; customerId: string },
    hash: string,
    meta: RequestMeta,
  ): Promise<void> {
    await this.generalTerms.acceptOnce({
      tenantId: contract.tenantId,
      customerId: contract.customerId,
      contractId: contract.id,
      hash,
      channel: 'remote',
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /**
   * Staff: lo que firmó (o firmará) el inquilino — texto, huella, firmas con
   * su evidencia y estado del enlace y de la reserva.
   */
  async signingRecord(
    tenantId: string,
    contractId: string,
    facilityScope?: string[] | null,
  ): Promise<ContractSigningRecordDto> {
    await this.contracts.detail(tenantId, contractId, facilityScope);
    const c = await this.admin.contract.findFirstOrThrow({
      where: { id: contractId, tenantId },
      select: {
        status: true,
        signedAt: true,
        signedTermsText: true,
        signingTokenHash: true,
        signingTokenExpiresAt: true,
        firstPaymentDeadline: true,
        createdAt: true,
        withdrawalDeadline: true,
        immediateStartRequestedAt: true,
        withdrawnAt: true,
        startDate: true,
        preOpening: true,
        preOpeningStartedAt: true,
        customer: { select: { customerType: true } },
        unit: {
          select: {
            facility: { select: { timezone: true } },
            unitType: { select: { propertyKind: true } },
          },
        },
      },
    });
    // Borrador: el texto que verá el inquilino por el enlace.
    const text =
      c.signedTermsText ??
      (
        await composeContractTerms(this.admin, tenantId, contractId, {
          withdrawalForm: this.withdrawalFor(c).applies,
        })
      ).text;
    const hash = termsHash(text);
    const rows = await this.admin.contractSignature.findMany({
      where: { tenantId, contractId },
      orderBy: { signedAt: 'desc' },
    });
    const now = Date.now();
    const unpaid =
      c.status !== 'draft' &&
      (await this.firstPaymentPending({ id: contractId, tenantId, status: c.status }));
    const holdActive =
      !!c.firstPaymentDeadline &&
      c.firstPaymentDeadline.getTime() > now &&
      (c.status === 'draft' || unpaid);
    return {
      status: c.status,
      signedAt: c.signedAt?.toISOString() ?? null,
      termsText: text,
      termsFrozen: !!c.signedTermsText,
      termsHash: hash,
      signatures: rows.map((r) => ({
        id: r.id,
        signerName: r.signerName,
        signerEmail: r.signerEmail,
        method: r.method,
        channel: r.channel,
        ipAddress: r.ipAddress,
        signedAt: r.signedAt.toISOString(),
        signatureImage: r.signatureImage,
        typedSignature: r.typedSignature,
        documentHash: r.documentHash,
        userAgent: r.userAgent,
        hashMatches: c.signedTermsText ? r.documentHash === hash : null,
      })),
      signingLinkActive:
        c.status === 'draft' &&
        !!c.signingTokenHash &&
        !!c.signingTokenExpiresAt &&
        c.signingTokenExpiresAt.getTime() > now,
      signingLinkExpiresAt:
        c.status === 'draft' && c.signingTokenHash
          ? (c.signingTokenExpiresAt?.toISOString() ?? null)
          : null,
      holdUntil: holdActive ? c.firstPaymentDeadline!.toISOString() : null,
      ...this.deadlineInfo(c, unpaid),
      generalTerms: await this.generalTerms.listForContract(tenantId, contractId),
      withdrawalDeadline: c.withdrawalDeadline?.toISOString().slice(0, 10) ?? null,
      immediateStartRequestedAt: c.immediateStartRequestedAt?.toISOString() ?? null,
      withdrawnAt: c.withdrawnAt?.toISOString() ?? null,
    };
  }

  /** Plazo para firmar y pagar y hasta cuándo se puede ampliar (pestaña Firma). */
  private deadlineInfo(
    c: {
      status: string;
      firstPaymentDeadline: Date | null;
      createdAt: Date;
      signedAt: Date | null;
    },
    unpaid: boolean,
  ): { paymentDeadline: string | null; paymentDeadlineMax: string | null } {
    const pending = !!c.firstPaymentDeadline && (c.status === 'draft' || unpaid);
    if (!pending) return { paymentDeadline: null, paymentDeadlineMax: null };
    const max = paymentDeadlineMax(c);
    const current = Math.max(c.firstPaymentDeadline!.getTime(), Date.now());
    return {
      paymentDeadline: c.firstPaymentDeadline!.toISOString(),
      paymentDeadlineMax: max.getTime() > current ? max.toISOString() : null,
    };
  }

  /**
   * Lo que se paga al activar el contrato: los meses del primer pago con el
   * cupón (o el descuento por prepago), el seguro y la fianza online.
   */
  private async firstPaymentOf(
    contractId: string,
    propertyKind: string,
  ): Promise<FirstPaymentQuoteDto> {
    const c = await this.admin.contract.findUniqueOrThrow({
      where: { id: contractId },
      select: {
        tenantId: true,
        startDate: true,
        preOpening: true,
        preOpeningStartedAt: true,
        priceMonthly: true,
        discountAmount: true,
        billingIntervalMonths: true,
        prepayDiscountPct: true,
        firstPaymentMonths: true,
        depositAmount: true,
        depositPaymentMethod: true,
        insurancePrice: true,
        insurancePlan: { select: { taxRate: true } },
        freeMonthsRemaining: true,
        promotion: { select: { code: true, name: true, durationMonths: true } },
        events: SELF_SERVICE_EVENTS,
        // La 1ª factura, si ya está: dice si gastó un mes gratis.
        invoices: {
          where: { kind: 'invoice', deletedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 1,
          select: { consumedBenefits: true },
        },
        couponRedemptions: {
          take: 1,
          select: {
            discountAmount: true,
            freeMonths: true,
            coupon: { select: { code: true, name: true, kind: true } },
          },
        },
      },
    });
    const coupon = c.couponRedemptions[0] ?? null;
    // Meses gratis que se aplican a ESTE pago: los pendientes o, con la factura
    // ya hecha, el que gastó ella. En un alta de autoservicio, ninguno: el
    // gratis va siempre después.
    const selfService = isSelfService(c);
    const firstInvoice = c.invoices[0];
    const usedFreeMonth = (firstInvoice?.consumedBenefits as { freeMonth?: boolean } | null)
      ?.freeMonth
      ? 1
      : 0;
    const freeMonths = c.freeMonthsRemaining + usedFreeMonth;
    const interval = c.billingIntervalMonths;
    const months = interval > 1 ? interval : c.firstPaymentMonths;
    const monthlyPrice = Number(c.priceMonthly) - Number(c.discountAmount);
    const prepayPct = interval > 1 ? Number(c.prepayDiscountPct) : 0;
    const discountAmount = coupon
      ? Number(coupon.discountAmount)
      : Math.round(monthlyPrice * months * prepayPct) / 100;
    // Reserva antes de la apertura: la primera mensualidad completa (sin prorrateo).
    const preOpening = c.preOpening && !c.preOpeningStartedAt;
    const fullPeriod = preOpening || interval > 1 || months > 1 || !!coupon;
    // Un mes sin cupón: del alta a fin de mes (y, desde el día que fije el
    // negocio, también el mes siguiente), con el seguro de los mismos días.
    const plan = fullPeriod
      ? null
      : firstMonthPlan(
          c.startDate.toISOString().slice(0, 10),
          await this.coupons.nextMonthFromDay(c.tenantId),
        );
    const insurance = plan
      ? firstMonthCents(Math.round(Number(c.insurancePrice ?? 0) * 100), plan).total / 100
      : Number(c.insurancePrice ?? 0) * months;
    const insuranceRate = Number(c.insurancePlan?.taxRate ?? 21);
    const quote = buildFirstPaymentQuote({
      monthlyPrice,
      months,
      vatRate: rentTax(propertyKind).taxRate,
      discountAmount,
      freeMonths: coupon?.freeMonths ?? 0,
      deposit: c.depositPaymentMethod === 'cash' ? 0 : Number(c.depositAmount),
      insuranceWithVat: Math.round(insurance * (100 + insuranceRate)) / 100,
      prorated: !fullPeriod,
      preOpening,
      firstMonth: plan,
      promotionFreeMonths: firstInvoice ? usedFreeMonth : selfService ? 0 : freeMonths,
      coupon: coupon
        ? { code: coupon.coupon.code, name: coupon.coupon.name, valid: true, message: null }
        : null,
    });
    // El descuento por venir recomendado no enseña su código.
    if (coupon?.coupon.kind === 'referral_friend') return { ...quote, referralFriend: true };
    // La promoción del contrato: descuento en las cuotas (todas o las primeras)
    // o cuotas gratis.
    return c.promotion
      ? {
          ...quote,
          promotion: {
            code: c.promotion.code,
            name: c.promotion.name,
            listPrice: Number(c.priceMonthly),
            monthlyDiscount: Number(c.discountAmount),
            freeMonths,
            durationMonths: freeMonths > 0 ? null : c.promotion.durationMonths,
            freeAfterFirstPayment: freeMonths > 0 && !quote.firstMonth?.freeMonth,
          },
        }
      : quote;
  }

  /** Público: firma el contrato vía token. Activa el contrato y emite el evento. */
  async signViaToken(
    token: string,
    input: PublicSignSubmitInput,
    meta: RequestMeta,
  ): Promise<SignResultDto> {
    const contract = await this.resolveToken(token);
    if (contract.status !== 'draft') {
      // Idempotente: ya firmado. Solo da sesión si queda algo por pagar (y
      // ha aceptado las condiciones generales).
      if (input.generalTermsHash) {
        await this.acceptGeneralTerms(contract, input.generalTermsHash, meta);
      }
      const pending = await this.firstPaymentPending(contract);
      const accepted = await this.generalTerms.isAccepted(contract.tenantId, contract.id);
      return {
        contractId: contract.id,
        status: contract.status,
        portalToken:
          pending && accepted
            ? await this.mintPortalToken(contract.tenantId, contract.customerId)
            : null,
      };
    }

    // Antes de pagar hay que aceptar las condiciones generales de contratación.
    if (!input.generalTermsHash) {
      throw new BadRequestException({
        code: 'general_terms_required',
        message: 'Debes aceptar las condiciones generales de contratación',
      });
    }
    // Empieza dentro del plazo de desistimiento: hay que pedirlo expresamente.
    const withdrawal = this.withdrawalFor(contract);
    if (withdrawal.immediateStartRequired && input.immediateStart !== true) {
      throw new BadRequestException({
        code: 'immediate_start_required',
        message:
          'Para empezar a usar el trastero antes de que acaben los 14 días para desistir, marca la casilla',
      });
    }
    // Se guarda la aceptación ANTES de firmar: si después falla la firma, el
    // contrato sigue en borrador; nunca queda firmado sin ella.
    await this.acceptGeneralTerms(contract, input.generalTermsHash, meta);

    // Google Analytics de quien firma (solo con «Aceptar todas»): el primer
    // pago se manda desde el servidor. No pisa el de la reserva.
    if (input.ga4) {
      await this.admin
        .forTenant(contract.tenantId)
        .contract.updateMany({
          where: { id: contract.id, ga4ClientId: null },
          data: { ga4ClientId: input.ga4.clientId, ga4SessionId: input.ga4.sessionId ?? null },
        })
        .catch(() => undefined);
    }

    await this.contracts.sign({
      tenantId: contract.tenantId,
      userId: null,
      contractId: contract.id,
      meta,
      signature: {
        signerName: input.signerName,
        signerEmail: contract.customer.email,
        method: input.method,
        signatureImage: input.method === 'drawn' ? (input.signatureImage ?? null) : null,
        typedSignature: input.method === 'typed' ? (input.typedSignature ?? null) : null,
        channel: 'remote',
      },
      // Self-service remoto: el acceso se emite al pagar la 1ª factura, no al firmar.
      // El inquilino de prueba no paga: lo recibe al firmar.
      deferAccessUntilPaid: !contract.customer.isTest,
      // La 1ª factura se prepara aquí, después de firmar.
      deferFirstInvoice: true,
      ...(input.termsHash ? { expectedTermsHash: input.termsHash } : {}),
      ...(withdrawal.applies && withdrawal.deadline
        ? {
            withdrawal: {
              deadline: withdrawal.deadline,
              immediateStartRequestedAt: withdrawal.immediateStartRequired ? new Date() : null,
            },
          }
        : {}),
    });

    if (!contract.customer.isTest) {
      // Firmado por enlace (reserva online o contrato del panel): entra en vigor
      // con el primer pago, así que la factura se emite al cobrarse. Si no paga
      // en plazo, el contrato se cancela solo y no queda ninguna factura. El
      // del panel tiene su plazo desde que firma.
      if (!contract.firstPaymentDeadline) {
        await this.admin.forTenant(contract.tenantId).contract.updateMany({
          where: { id: contract.id, firstPaymentDeadline: null },
          data: {
            firstPaymentDeadline: new Date(Date.now() + BOOKING_HOLD_HOURS * 3_600_000),
          },
        });
      }
      await this.maybeIssueFirstInvoice(contract.tenantId, contract.id, contract.customerId, {
        issueOnPayment: true,
      });
      // El enlace de la firma sirve para pagar hasta el plazo (el del panel
      // caduca a los 7 días de pedir la firma, que puede ser antes).
      const fresh = await this.admin.forTenant(contract.tenantId).contract.findUnique({
        where: { id: contract.id },
        select: { firstPaymentDeadline: true, signingTokenExpiresAt: true },
      });
      if (
        fresh?.firstPaymentDeadline &&
        (!fresh.signingTokenExpiresAt || fresh.signingTokenExpiresAt < fresh.firstPaymentDeadline)
      ) {
        await this.admin.forTenant(contract.tenantId).contract.update({
          where: { id: contract.id },
          data: { signingTokenExpiresAt: fresh.firstPaymentDeadline },
        });
      }
      // Correo con el contrato firmado, lo que hay que pagar y el botón para pagar.
      this.events.emit(DOMAIN_EVENTS.first_payment_pending, {
        tenantId: contract.tenantId,
        contractId: contract.id,
        payUrl: `${await this.signBaseUrl(contract.tenantId)}/sign/${token}`,
      } satisfies FirstPaymentPendingPayload);
    }

    return {
      contractId: contract.id,
      status: 'active',
      portalToken: await this.mintPortalToken(contract.tenantId, contract.customerId),
    };
  }

  /** Staff: lista las firmas de un contrato (registro probatorio). */
  async listSignatures(
    tenantId: string,
    contractId: string,
    facilityScope?: string[] | null,
  ): Promise<ContractSignatureDto[]> {
    await this.contracts.detail(tenantId, contractId, facilityScope);
    const rows = await this.admin.contractSignature.findMany({
      where: { tenantId, contractId },
      orderBy: { signedAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      signerName: r.signerName,
      signerEmail: r.signerEmail,
      method: r.method,
      channel: r.channel,
      ipAddress: r.ipAddress,
      signedAt: r.signedAt.toISOString(),
    }));
  }

  // --------------------------------------------------------------------------

  private async resolveToken(token: string) {
    const dot = token.indexOf('.');
    const contractId = dot > 0 ? token.slice(0, dot) : '';
    const secret = dot > 0 ? token.slice(dot + 1) : '';
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      contractId,
    );
    if (!contractId || !secret || !isUuid) {
      throw new UnauthorizedException({
        code: 'signing_token_invalid',
        message: 'Enlace inválido',
      });
    }
    const contract = await this.admin.contract.findUnique({
      where: { id: contractId },
      include: {
        customer: {
          select: {
            isTest: true,
            email: true,
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
          },
        },
        unit: {
          select: {
            code: true,
            facility: { select: { name: true, timezone: true } },
            unitType: { select: { propertyKind: true } },
          },
        },
      },
    });
    if (!contract || !contract.signingTokenHash || !contract.signingTokenExpiresAt) {
      throw new UnauthorizedException({
        code: 'signing_token_invalid',
        message: 'Enlace inválido',
      });
    }
    if (contract.signingTokenExpiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException({
        code: 'signing_token_expired',
        message: 'El enlace de firma ha caducado',
      });
    }
    const ok = await argonVerify(contract.signingTokenHash, secret);
    if (!ok) {
      throw new UnauthorizedException({
        code: 'signing_token_invalid',
        message: 'Enlace inválido',
      });
    }
    return contract;
  }

  /** Web donde se firma: con dominio propio verificado, la del tenant (el proxy deja pasar /sign). */
  private async signBaseUrl(tenantId: string): Promise<string> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { customDomain: true, customDomainVerifiedAt: true },
    });
    return tenant?.customDomain && tenant.customDomainVerifiedAt
      ? `https://${tenant.customDomain}`
      : this.config.get('WEB_BASE_URL', { infer: true });
  }

  private async mintPortalToken(tenantId: string, customerId: string): Promise<string> {
    // `sv` = versión de sesión vigente: si el staff revocó las sesiones del
    // inquilino, el token nuevo nace con la versión actual (ver PortalService).
    const customer = await this.admin.customer.findFirst({
      where: { id: customerId, tenantId },
      select: { portalSessionVersion: true },
    });
    return this.jwt.sign(
      { customerId, tenantId, purpose: 'portal', sv: customer?.portalSessionVersion ?? 0 },
      {
        secret: this.portalSecret(),
        expiresIn: PORTAL_TOKEN_TTL_SECONDS,
        jwtid: randomUUID(),
      },
    );
  }

  /** Best-effort: emite la 1ª factura del contrato si aún no tiene ninguna. */
  /** 1ª factura del contrato (ver `FirstInvoiceService`). No lanza. */
  private async maybeIssueFirstInvoice(
    tenantId: string,
    contractId: string,
    customerId: string,
    opts: { issueOnPayment?: boolean } = {},
  ): Promise<void> {
    await this.firstInvoice.issueIfMissing(tenantId, contractId, customerId, opts);
  }

  /**
   * Self-service del inquilino existente: contrata un trastero adicional
   * disponible desde su portal. Crea el contrato, lo firma (acceso diferido al
   * pago), emite la 1ª factura y devuelve los ids para pagar online. El acceso
   * se emite al pagar la 1ª factura (mismo flujo que el booking público).
   */
  /** Portal: resumen del pago al contratar un trastero (meses, cupón, IVA y fianza). */
  async quoteForExistingCustomer(args: {
    tenantId: string;
    customerId: string;
    unitId: string;
    months: number;
    couponCode?: string | undefined;
    startDate?: string | undefined;
  }): Promise<FirstPaymentQuoteDto> {
    const unit = await this.admin.unit.findFirst({
      where: {
        id: args.unitId,
        tenantId: args.tenantId,
        OR: [
          { status: 'available' },
          {
            status: 'reserved',
            waitlistHolds: {
              some: heldEntryWhere(args.tenantId, args.customerId),
            },
          },
        ],
        facility: { deletedAt: null, isActive: true },
        unitType: { isActive: true },
      },
      select: {
        unitTypeId: true,
        facilityId: true,
        facility: { select: { preOpening: true } },
        basePriceMonthly: true,
        unitType: { select: { propertyKind: true, defaultDepositAmount: true } },
      },
    });
    if (!unit) {
      throw new BadRequestException({
        code: 'unit_not_available',
        message: 'El trastero ya no está disponible',
      });
    }
    const customer = await this.admin.customer.findFirst({
      where: { id: args.customerId, tenantId: args.tenantId, deletedAt: null },
      select: { depositExempt: true },
    });
    const facility = await this.admin.forTenant(args.tenantId).facility.findUnique({
      where: { id: unit.facilityId },
      select: { timezone: true },
    });
    const quote = await this.coupons.quoteFirstPayment(args.tenantId, {
      monthlyPrice: Number(unit.basePriceMonthly),
      months: args.months,
      unitTypeId: unit.unitTypeId,
      facilityId: unit.facilityId,
      propertyKind: unit.unitType.propertyKind,
      deposit: customer?.depositExempt ? 0 : Number(unit.unitType.defaultDepositAmount ?? 0),
      couponCode: args.couponCode,
      isNewCustomer: await this.coupons.isNewCustomer(args.tenantId, args.customerId),
      customerId: args.customerId,
      preOpening: unit.facility.preOpening,
      ...(unit.facility.preOpening ? { months: 1 } : {}),
      // Desde el día que elija (hoy, en la hora del local, si no dice nada).
      startDate: unit.facility.preOpening
        ? todayInTimezone(facility?.timezone ?? undefined)
            .toISOString()
            .slice(0, 10)
        : bookingStartDate(args.startDate, facility?.timezone),
    });
    // Plazo para firmar y pagar: lo elige el negocio y se enseña antes de contratar.
    return { ...quote, paymentHoldHours: await this.portalUnitPaymentHours(args.tenantId) };
  }

  async bookForExistingCustomer(args: {
    tenantId: string;
    customerId: string;
    unitId: string;
    months?: FirstPaymentMonths;
    couponCode?: string | undefined;
    startDate?: string | undefined;
    meta: RequestMeta;
  }): Promise<{
    contractId: string;
    signingToken: string;
    invoiceId: string | null;
    portalToken: string;
  }> {
    const { tenantId, customerId } = args;
    const couponCode = args.couponCode?.trim() || undefined;
    const customer = await this.admin.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) {
      throw new NotFoundException({
        code: 'customer_not_found',
        message: 'Inquilino no encontrado',
      });
    }
    // De uno en uno: sin el candado, dos peticiones a la vez se saltarían el tope.
    return this.admin.$transaction(
      async (lock) => {
        const [row] = await lock.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${tenantId}), hashtext(${`portal-booking:${customerId}`})) AS locked`;
        if (!row?.locked) {
          throw new ConflictException({
            code: 'booking_in_progress',
            message: 'Ya estamos preparando tu contrato: espera unos segundos',
          });
        }
        await this.assertCanBookAnother(tenantId, customerId);
        const booked = await this.reserveAndDraft(args, couponCode);
        this.events.emit(DOMAIN_EVENTS.booking_created, {
          tenantId,
          contractId: booked.contractId,
          customerId,
          channel: 'portal',
        } satisfies BookingCreatedPayload);
        return booked;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  }

  /** Un solo trastero reservado sin pagar a la vez, y sin facturas vencidas. */
  private async assertCanBookAnother(tenantId: string, customerId: string): Promise<void> {
    const reason = await this.bookingBlock(tenantId, customerId);
    if (reason === 'unpaid_reservation') {
      throw new ConflictException({
        code: 'booking_pending_payment',
        message:
          'Ya tienes un trastero reservado sin pagar: fírmalo y págalo, o anula la reserva para elegir otro',
      });
    }
    if (reason === 'overdue_invoices') {
      throw new ConflictException({
        code: 'booking_with_debt',
        message: 'Tienes facturas vencidas: págalas para poder contratar otro trastero',
      });
    }
  }

  /** Por qué no puede contratar ahora otro trastero, o null. */
  async bookingBlock(
    tenantId: string,
    customerId: string,
  ): Promise<'unpaid_reservation' | 'overdue_invoices' | null> {
    const unpaid = await this.admin.contract.count({
      where: {
        tenantId,
        customerId,
        deletedAt: null,
        status: { in: ['draft', 'active'] },
        firstPaymentDeadline: { not: null },
        invoices: { none: { kind: 'invoice', status: 'paid', deletedAt: null } },
      },
    });
    if (unpaid > 0) return 'unpaid_reservation';

    const today = todayInTimezone();
    const overdue = await this.admin.invoice.findMany({
      where: {
        tenantId,
        customerId,
        deletedAt: null,
        kind: 'invoice',
        OR: [{ status: 'overdue' }, { status: 'issued', dueDate: { lt: today } }],
        ...NO_PAYMENT_IN_FLIGHT,
      },
      select: { id: true },
    });
    for (const invoice of overdue) {
      // Con un plan de pagos al día no cuenta como deuda.
      const due = await planInstallmentDue(
        this.admin,
        invoice.id,
        today.toISOString().slice(0, 10),
      );
      if (due && !due.late) continue;
      if (!due && (await invoiceInActivePlan(this.admin, invoice.id))) continue;
      return 'overdue_invoices';
    }
    return null;
  }

  private async reserveAndDraft(
    args: {
      tenantId: string;
      customerId: string;
      unitId: string;
      months?: FirstPaymentMonths;
      startDate?: string | undefined;
      meta: RequestMeta;
    },
    couponCode: string | undefined,
  ): Promise<{
    contractId: string;
    signingToken: string;
    invoiceId: string | null;
    portalToken: string;
  }> {
    const { tenantId, customerId, unitId } = args;
    // El trastero debe estar disponible y en un local donde el inquilino ya
    // tiene un contrato activo (mismo criterio que la disponibilidad del portal).
    // Se reserva en la misma transacción (con candado por trastero) para que
    // nadie se lo lleve mientras lee y firma el contrato.
    const unit = await this.admin.forTenant(tenantId).$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext(${unitId}))`;
      const u = await tx.unit.findFirst({
        where: {
          id: unitId,
          tenantId,
          facility: { deletedAt: null, isActive: true },
          unitType: { isActive: true },
        },
        include: { unitType: { select: { defaultDepositAmount: true } } },
      });
      // Guardado para él desde la lista de espera: está «reservado» a su nombre.
      const held = await tx.waitlistEntry.findFirst({
        where: heldEntryWhere(tenantId, customerId, unitId),
        select: { id: true },
      });
      if (
        !u ||
        !(u.status === 'available' || (held && u.status === 'reserved')) ||
        (await unitHeldByOther(tx, {
          unitId,
          customerId,
          ...(held ? { waitlistEntryId: held.id } : {}),
        }))
      ) {
        throw new BadRequestException({
          code: 'unit_not_available',
          message: 'El trastero ya no está disponible',
        });
      }
      const ownsFacility = await tx.contract.findFirst({
        where: {
          tenantId,
          customerId,
          status: { in: ['active', 'ending'] },
          deletedAt: null,
          unit: { facilityId: u.facilityId },
        },
        select: { id: true },
      });
      if (!ownsFacility) {
        throw new BadRequestException({
          code: 'facility_not_allowed',
          message: 'Solo puedes contratar trasteros de tu mismo local',
        });
      }
      if (!held) {
        await tx.unit.update({ where: { id: u.id }, data: { status: 'reserved' } });
        await tx.unitStatusHistory.create({
          data: {
            tenantId,
            unitId: u.id,
            previousStatus: 'available',
            newStatus: 'reserved',
            changedByUserId: null,
            reason: 'Contratación desde el área de clientes',
          },
        });
      }
      return { ...u, waitlistEntryId: held?.id };
    });
    // Si algo falla, lo que estaba guardado para él sigue guardado.
    const release = async () => {
      if (unit.waitlistEntryId) return;
      await this.admin
        .forTenant(tenantId)
        .unit.updateMany({
          where: { id: unitId, status: 'reserved' },
          data: { status: 'available' },
        })
        .catch(() => undefined);
    };

    // Si el staff creó una oferta para este trastero (y se le muestra al
    // inquilino en el portal), se aplica al contratarlo.
    const promos = await this.admin.promotion.findMany({
      where: { tenantId, isActive: true, discountType: 'free_months' },
    });
    const offer = promos.map((p) => toActiveUnitOffer(p)).find((o) => o?.unitId === unitId);
    if (offer && couponCode) {
      await release();
      throw new BadRequestException({
        code: 'unit_has_offer',
        message: 'Este trastero ya tiene una oferta: no se combina con un cupón',
      });
    }

    // Hoy en la zona del local (entre las 00:00 y las 02:00 la fecha UTC es la de ayer).
    const facility = await this.admin.forTenant(tenantId).facility.findUnique({
      where: { id: unit.facilityId },
      select: { timezone: true },
    });
    let startDate: string;
    try {
      startDate = bookingStartDate(args.startDate, facility?.timezone);
    } catch (err) {
      await release();
      throw err;
    }
    let contract: Awaited<ReturnType<ContractsService['create']>>;
    try {
      contract = await this.contracts.create({
        tenantId,
        userId: null,
        input: {
          ...(offer ? { promotionCode: offer.code } : {}),
          ...(unit.waitlistEntryId ? { waitlistEntryId: unit.waitlistEntryId } : {}),
          customerId,
          unitId,
          startDate,
          billingCycle: 'monthly',
          billingIntervalMonths: 1,
          firstPaymentMonths: args.months ?? 1,
          ...(couponCode ? { couponCode } : {}),
          prepayDiscountPct: 0,
          priceMonthly: Number(unit.basePriceMonthly),
          discountAmount: 0,
          depositAmount: Number(unit.unitType.defaultDepositAmount ?? 0),
          depositPaymentMethod: 'online',
          cancellationNoticeDays: 15,
          autoRenew: true,
        },
        meta: args.meta,
      });
    } catch (err) {
      await release();
      throw err;
    }
    // El inquilino firma en la página del contrato (lee las condiciones, firma
    // y paga, como en la reserva online). Si no firma y paga en plazo, el cron
    // cancela el borrador y libera el trastero. El plazo lo elige el negocio
    // (Reservas → Ajustes) y queda en el contrato, que lo dice en su texto.
    const holdHours = await this.portalUnitPaymentHours(tenantId);
    await this.admin.forTenant(tenantId).contract.update({
      where: { id: contract.id },
      data: {
        firstPaymentDeadline: new Date(Date.now() + holdHours * 3_600_000),
        paymentHoldHours: holdHours,
      },
    });
    const { token } = await this.generateSigningToken(contract.id);
    return {
      contractId: contract.id,
      signingToken: token,
      invoiceId: null,
      portalToken: await this.mintPortalToken(tenantId, customerId),
    };
  }

  /** Horas que da el negocio para firmar y pagar un trastero del área de clientes. */
  async portalUnitPaymentHours(tenantId: string): Promise<number> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { portalUnitPaymentHours: true },
    });
    return t?.portalUnitPaymentHours ?? BOOKING_HOLD_HOURS;
  }

  /**
   * Cancela los contratos de booking self-service cuya 1ª factura no se pagó en
   * plazo: libera la unidad y anula la factura. Si la factura SÍ se pagó, limpia
   * el plazo (deja de ser candidato). Cross-tenant (lo llama el cron).
   */
  async expireUnpaidBookings(): Promise<{ cancelled: number }> {
    const now = new Date();
    const candidates = await this.admin.contract.findMany({
      where: {
        firstPaymentDeadline: { lt: now },
        status: { in: ['active', 'draft'] },
        deletedAt: null,
      },
      select: { id: true, tenantId: true, customerId: true, offlinePaymentMethod: true },
    });
    let cancelled = 0;
    for (const c of candidates) {
      const paid = await this.admin.invoice.findFirst({
        where: { tenantId: c.tenantId, contractId: c.id, status: 'paid', kind: 'invoice' },
        select: { id: true },
      });
      if (paid) {
        // Pagó a tiempo (o el acceso ya se emitió): deja de ser candidato.
        await this.admin.forTenant(c.tenantId).contract.update({
          where: { id: c.id },
          data: { firstPaymentDeadline: null },
        });
        continue;
      }
      // Pago en marcha (adeudo SEPA que liquida en días, remesa sin confirmar):
      // no se cancela. Se vuelve a mirar en la siguiente pasada; si el cobro
      // falla, la reserva caduca entonces.
      if (await this.paidWithoutInvoice(c.tenantId, c.id)) continue;
      // Hay dinero entregado a cuenta: cancelar dejaría un cobro que nadie
      // devuelve. Lo decide el equipo.
      if (await this.hasMoneyOnAccount(c.tenantId, c.id)) {
        await this.noticePartialPayment(c.tenantId, c.id);
        continue;
      }
      const inFlight = await this.admin.invoice.count({
        where: {
          tenantId: c.tenantId,
          contractId: c.id,
          kind: 'invoice',
          // También el borrador que se emite al cobrarse (cobro con tarjeta en curso).
          ...PAYABLE_INVOICE_WHERE,
          deletedAt: null,
          NOT: NO_PAYMENT_IN_FLIGHT,
        },
      });
      if (inFlight > 0) continue;
      // Eligió domiciliar y ya firmó el mandato: se cobra en la próxima remesa.
      if (c.offlinePaymentMethod === 'sepa_debit') {
        const mandate = await this.admin.sepaMandate.count({
          where: {
            tenantId: c.tenantId,
            customerId: c.customerId,
            status: 'active',
            signatureStatus: { in: ['signed', 'external'] },
          },
        });
        if (mandate > 0) continue;
      }
      try {
        await this.cancelUnpaidBooking(c.tenantId, c.id, 'Reserva sin pago en plazo');
        // Se le avisa de que la reserva se ha cancelado y de cómo volver a reservar.
        this.events.emit(DOMAIN_EVENTS.booking_expired, {
          tenantId: c.tenantId,
          contractId: c.id,
          customerId: c.customerId,
        } satisfies BookingExpiredPayload);
        cancelled += 1;
      } catch (err) {
        this.logger.warn(
          `No se pudo expirar el booking del contrato ${c.id}: ${(err as Error).message}`,
        );
      }
    }
    if (cancelled > 0) this.logger.log(`Bookings impagados expirados: ${cancelled}`);
    return { cancelled };
  }

  /** Pagó, pero su factura no se pudo emitir (sigue en borrador con el cobro). */
  private async paidWithoutInvoice(tenantId: string, contractId: string): Promise<boolean> {
    const count = await this.admin.forTenant(tenantId).invoice.count({
      where: {
        tenantId,
        contractId,
        kind: 'invoice',
        status: 'draft',
        amountPaid: { gt: 0 },
        deletedAt: null,
      },
    });
    return count > 0;
  }

  /** ¿Se ha cobrado algo (factura o fianza) de una reserva sin pagar del todo? */
  private async hasMoneyOnAccount(tenantId: string, contractId: string): Promise<boolean> {
    const count = await this.admin.forTenant(tenantId).payment.count({
      where: {
        tenantId,
        status: { in: ['succeeded', 'partially_refunded'] },
        methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
        invoice: { contractId, status: { notIn: ['cancelled', 'rectified'] }, deletedAt: null },
      },
    });
    return count > 0;
  }

  private async noticePartialPayment(tenantId: string, contractId: string): Promise<void> {
    const link = `/contracts/${contractId}`;
    const already = await this.admin.forTenant(tenantId).notification.count({
      where: { tenantId, type: 'booking.partial_payment', link },
    });
    if (already > 0) return;
    await this.events
      .emitAsync(DOMAIN_EVENTS.staff_notice, {
        tenantId,
        type: 'booking.partial_payment',
        title: 'Reserva fuera de plazo con un cobro a medias',
        body: 'El plazo de pago ha vencido, pero hay dinero cobrado a cuenta: la reserva no se cancela sola. Cobra el resto, o devuelve lo entregado y cancela el contrato.',
        link,
        contractId,
      } satisfies StaffNoticePayload)
      .catch((err: unknown) =>
        this.logger.error(
          `Aviso de reserva con cobro a medias sin enviar (${contractId}): ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /** Cancela una reserva sin pagar: libera el trastero y anula sus facturas. */
  private async cancelUnpaidBooking(
    tenantId: string,
    contractId: string,
    reason: string,
  ): Promise<void> {
    await this.contracts.cancel({
      tenantId,
      userId: null,
      contractId,
      input: { reason },
      meta: {},
    });
    const unpaid = await this.admin.invoice.findMany({
      where: {
        tenantId,
        contractId,
        status: { in: ['issued', 'overdue', 'draft'] },
        deletedAt: null,
      },
      select: { id: true },
    });
    for (const inv of unpaid) {
      await this.invoices
        .cancel({ tenantId, userId: null, invoiceId: inv.id, input: { reason }, meta: {} })
        .catch((err) =>
          this.logger.warn(`No se pudo anular la factura ${inv.id}: ${(err as Error).message}`),
        );
    }
  }

  /**
   * El inquilino anula una reserva suya que aún no ha pagado. Solo las que hizo
   * él (web o área de clientes), nunca un contrato preparado por el equipo ni
   * con un cobro en marcha.
   */
  async cancelOwnBooking(tenantId: string, customerId: string, contractId: string): Promise<void> {
    const contract = await this.admin.contract.findFirst({
      where: { id: contractId, ...ownUnpaidBookingWhere(tenantId, customerId) },
      select: { id: true },
    });
    if (!contract) {
      throw new NotFoundException({
        code: 'booking_not_found',
        message: 'No hay ninguna reserva tuya sin pagar que anular',
      });
    }
    const inFlight = await this.admin.invoice.count({
      where: {
        tenantId,
        contractId,
        deletedAt: null,
        ...PAYABLE_INVOICE_WHERE,
        NOT: NO_PAYMENT_IN_FLIGHT,
      },
    });
    if (await this.hasMoneyOnAccount(tenantId, contractId)) {
      throw new ConflictException({
        code: 'booking_has_payments',
        message: 'Ya hay un cobro de esta reserva: habla con el negocio para anularla',
      });
    }
    if (inFlight > 0 || (await this.paidWithoutInvoice(tenantId, contractId))) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message: 'Hay un cobro en marcha de esta reserva: espera a que se resuelva',
      });
    }
    await this.cancelUnpaidBooking(tenantId, contractId, 'Anulada por el inquilino');
  }
}

/** Aviso de la lista de espera que aún le guarda un trastero. */
function heldEntryWhere(
  tenantId: string,
  customerId: string,
  unitId?: string,
): Prisma.WaitlistEntryWhereInput {
  return {
    tenantId,
    customerId,
    status: 'notified',
    holdExpiresAt: { gt: new Date() },
    ...(unitId ? { heldUnitId: unitId } : {}),
  };
}

/** Día de inicio pedido al contratar desde el área: entre hoy y el máximo. */
function bookingStartDate(wanted: string | undefined, timezone: string | null | undefined): string {
  const today = todayInTimezone(timezone ?? undefined);
  const first = today.toISOString().slice(0, 10);
  if (!wanted) return first;
  const last = new Date(today.getTime() + PORTAL_BOOKING_MAX_DAYS_AHEAD * 86_400_000)
    .toISOString()
    .slice(0, 10);
  if (wanted < first || wanted > last || Number.isNaN(Date.parse(wanted))) {
    throw new BadRequestException({
      code: 'invalid_start_date',
      message: `El inicio debe estar entre hoy y dentro de ${PORTAL_BOOKING_MAX_DAYS_AHEAD} días`,
    });
  }
  return wanted;
}

/** Reservas que el inquilino hizo él mismo (sin usuario del equipo) y no ha pagado. */
function ownUnpaidBookingWhere(tenantId: string, customerId: string): Prisma.ContractWhereInput {
  return {
    tenantId,
    customerId,
    deletedAt: null,
    status: { in: ['draft', 'active'] },
    firstPaymentDeadline: { not: null },
    events: { some: { eventType: 'created', createdByUserId: null } },
    invoices: { none: { kind: 'invoice', status: 'paid', deletedAt: null } },
    // Una reserva antes de la apertura ya firmada tiene sus propias condiciones.
    OR: [{ preOpening: false }, { status: 'draft' }],
  };
}

/** Solo reservas online sin firmar, con fianza y fuera de la preapertura. */
function canChooseDepositAtFacility(
  contract: {
    status: string;
    depositAmount: unknown;
    firstPaymentDeadline: Date | null;
    preOpening: boolean;
  },
  offlineCashEnabled: boolean,
): boolean {
  return (
    offlineCashEnabled &&
    contract.status === 'draft' &&
    contract.firstPaymentDeadline !== null &&
    !contract.preOpening &&
    Number(contract.depositAmount) > 0
  );
}

function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
