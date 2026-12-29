import { randomUUID } from 'node:crypto';

import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@storageos/database';
import {
  defaultTaxCategory,
  isManualPaymentMethod,
  returnCodeLabel,
  isValidSpanishTaxId,
  normalizeTaxId,
  taxCategoryAllowsRate,
  type InvoiceTaxCategory,
  NON_CASH_PAYMENT_METHODS,
  legacyBalanceNumber,
} from '@storageos/shared';

import { BILL_TO_SELECT, billToParty } from '../../common/bill-to';
import { assertCashDayOpen, invoiceFacilityId } from '../../common/cash-day';
import { customerScopeWhere } from '../../common/customer-scope';
import { assertFacilityAllowed, invoiceFacilityWhere } from '../../common/facility-scope';
import { paymentHeadId } from '../../common/first-payment';
import { assertFiscalPeriodOpen } from '../../common/fiscal-closure';
import {
  emailLocale,
  formatDateLong,
  formatEur,
  todayInTimezone,
  zonedDayStart,
} from '../../common/format';
import { insensitiveContains } from '../../common/insensitive-match';
import {
  frozenParties,
  refreezeRecipient,
  type InvoiceRecipientData,
} from '../../common/invoice-parties';
import {
  addAmounts,
  isAtLeast,
  isGreaterThan,
  lineCents,
  subtractAmounts,
  toCents,
} from '../../common/money';
import { pageArgs, type PageRequest } from '../../common/pagination';
import { invoiceInActivePlan } from '../../common/payment-plan-guard';
import { tenantPortalLoginUrl } from '../../common/portal-url';
import { isUniqueViolation } from '../../common/prisma-errors';
import {
  assertNotInSepaRemittance,
  assertNoUnappliedDebit,
  CHARGEABLE_MANDATE_WHERE,
  hasIncomingPayment,
  hasPaymentInFlight,
  PAYABLE_INVOICE_WHERE,
} from '../../common/sepa-remittance-guard';
import { tenantFiscalDataMissing } from '../../common/tenant-readiness';
import { HoldedSettingsService } from '../accounting/holded-settings.service';
import { HoldedSyncService } from '../accounting/holded-sync.service';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type DomainEventPayload,
  type InvoiceCancelledPayload,
  type InvoicePaymentRevertedPayload,
  type InvoiceRefundedPayload,
  type PaymentDisputeWonPayload,
  type PlatformFeeRefundFailedPayload,
  type InvoiceVoidedPayload,
  type InvoiceRemindersEnabledPayload,
  type StaffNoticePayload,
} from '../automations/domain-events';
import { CommunicationsService } from '../communications/communications.service';
import { overdueInvoiceWhere } from '../dashboard/today-filters';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';
import { GoCardlessChargeService } from '../payments/gocardless/gocardless-charge.service';
import { PAYMENT_GATEWAY, type PaymentGateway } from '../payments/payment-gateway.interface';
import { applicationFeeRefundCents } from '../payments/stripe-connect/application-fee';
import { markSepaItemReturned } from '../sepa/sepa-items';

import { isSimplifiedInvoice } from './aeat-client/verifactu-xml-builder';
import { noticeCancelledContractCharge } from './cancelled-contract-notice';
import { InvoiceSeriesService } from './invoice-series.service';
import { InvoicingModeService } from './invoicing-mode.service';
import { overpaidCents } from './overpayment';
import { buildReminderSummary, remindersOfInvoice } from './reminder-summary';
import { assertRefundRepeats, unconfirmedRefund } from './unconfirmed-refund';
import { VerifactuDispatcher } from './verifactu-dispatcher.service';
import { VerifactuRecordsService } from './verifactu-records.service';
import { VerifactuService } from './verifactu.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type {
  Invoice,
  InvoiceItem,
  InvoiceStatus,
  InvoiceType,
  PaymentMethodType,
} from '@storageos/database';
import type {
  BulkInvoiceActionResultDto,
  CancelInvoiceInput,
  LateFeePreviewDto,
  CorrectionMethodValue,
  CreateInvoiceInput,
  CreateInvoiceItemInput,
  InvoiceDto,
  InvoiceItemDto,
  InvoicePaymentFilterValue,
  InvoiceSortValue,
  InvoiceStatusValue,
  InvoiceTotalsDto,
  InvoiceTypeFilterValue,
  InvoiceTypeValue,
  MarkPaidManuallyInput,
  MarkPaymentReturnedInput,
  RectifyInvoiceInput,
  RectifyInvoiceItemInput,
  RefundInvoiceInput,
  SignedDownloadDto,
  UpdateInvoiceInput,
  VerifactuRecordDto,
  VoidInvoiceInput,
} from '@storageos/shared';

/** Registro de un cobro a mano (efectivo, transferencia, Bizum…). */
export interface ManualPaymentArgs {
  tenantId: string;
  userId: string | null;
  invoiceId: string;
  facilityScope?: string[] | null;
  input: MarkPaidManuallyInput;
  meta: RequestMeta;
  /**
   * Registro a mano desde el panel: el mismo cobro dos veces en unos segundos
   * es un doble clic (409), no dos cobros. Y si la factura se emite al cobrarse
   * y no se puede emitir, no se registra (quien lo hace ve el motivo). Sin
   * marcar es dinero que ya entró: se guarda siempre y se avisa al equipo.
   */
  rejectDuplicate?: boolean;
  /**
   * Cobro conjunto (factura + su fianza en un solo pago): no lanza el aviso de
   * pagado; quien reparte el cobro lo lanza una vez, con todo ya pagado.
   */
  silentPaidEvent?: boolean;
  /**
   * La nota identifica el cobro (la orden de Redsys): si la factura ya tiene uno
   * con ella, 409 `payment_already_applied` en vez de registrarlo otra vez.
   */
  onceByNote?: boolean;
  /**
   * Se ejecuta en la misma transacción que crea el cobro, con la factura
   * bloqueada: lo que tiene que quedar registrado con él o no quedar (el adeudo
   * de una remesa). Si lanza, el cobro tampoco se registra.
   */
  onRegistered?: (tx: Prisma.TransactionClient, paymentId: string) => Promise<void>;
  /**
   * Registra el cobro dentro de una transacción ya abierta (varios cobros que
   * van juntos o no van). El rastro y los avisos no salen hasta que quien la
   * abrió los lance, con ella confirmada.
   */
  joinTx?: { tx: Prisma.TransactionClient; afterCommit: (() => Promise<void>)[] };
}

/** Retención de IRPF: sobre la base de las líneas sujetas o exentas. */
function withholdingCentsOf(
  items: Pick<InvoiceItem, 'total' | 'taxAmount' | 'taxCategory'>[],
  pct: number,
): number {
  if (pct <= 0) return 0;
  const baseCents = items
    .filter((it) => it.taxCategory === 'S1' || it.taxCategory.startsWith('E'))
    .reduce((sum, it) => sum + toCents(it.total) - toCents(it.taxAmount), 0);
  return Math.max(0, Math.round((baseCents * pct) / 100));
}

/** Justificante de fianza de un contrato (`createDepositReceipt`). */
export interface DepositReceiptArgs {
  tenantId: string;
  userId: string | null;
  contractId: string;
  customerId: string;
  contractNumber: string;
  amount: number;
  dueDate: Date | null;
  bundledWithInvoiceId: string | null;
  /**
   * Va con el primer pago de una reserva online, que aún no se ha cobrado:
   * queda «pendiente de pago» (sin PDF) hasta que entra el cobro. Si la
   * reserva caduca, se anula sin haberse emitido.
   */
  awaitingPayment?: boolean;
}

/** Tipo fiscal de la línea: el indicado (validado) o el de por defecto según el tipo. */
function lineTaxCategory(taxRate: number, category?: InvoiceTaxCategory): InvoiceTaxCategory {
  const c = category ?? defaultTaxCategory(taxRate);
  if (!taxCategoryAllowsRate(c, taxRate)) {
    throw new BadRequestException({
      code: 'exempt_line_with_vat',
      message: 'Una línea exenta o no sujeta va al 0 % de IVA',
    });
  }
  return c;
}

/** El mensaje que dejó la AEAT en la respuesta del último registro (sin el del modo de pruebas). */
function aeatResponseMessage(response: Prisma.JsonValue | null): string | null {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
  const { message, mode } = response as Record<string, unknown>;
  if (mode === 'stub' || typeof message !== 'string' || !message.trim()) return null;
  return message.trim();
}

const ALLOWED_TRANSITIONS: Record<InvoiceStatusValue, InvoiceStatusValue[]> = {
  draft: ['issued', 'cancelled'],
  // Emitida: no se «cancela»; se anula con rectificativa (`rectified`).
  issued: ['paid', 'overdue', 'rectified', 'refunded', 'partially_refunded'],
  overdue: ['paid', 'rectified', 'refunded', 'partially_refunded'],
  paid: ['refunded', 'partially_refunded'],
  partially_refunded: ['refunded'],
  refunded: [],
  cancelled: [],
  rectified: [],
};

type InvoiceWithRelations = Invoice & {
  items: InvoiceItem[];
  owner?: { legalName: string } | null;
  // Nullable desde Fase 13A.3 (F2 sin destinatario identificado).
  customer: {
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
    customerType: 'individual' | 'business';
    email: string | null;
    billingEmail: string | null;
  } | null;
  contract: {
    contractNumber: string;
    offlinePaymentMethod: string | null;
    unit: { id: string; code: string; facility: { id: string; name: string } } | null;
  } | null;
  series: { code: string };
  rectifiesInvoice: { id: string; invoiceNumber: string; issueDate: Date | null } | null;
  /** Solo las compensaciones con un abono (`credit_note`). */
  payments: { amount: Prisma.Decimal }[];
  rectifiedBy: { id: string; invoiceNumber: string; status: string; total: Prisma.Decimal }[];
  lateFeeInvoice: { id: string } | null;
  /** Local de una factura sin contrato (pase nocturno, factura a mano…). */
  facility?: { id: string; name: string } | null;
  productSale?: { facility: { id: string; name: string } } | null;
  /** La fianza que se paga con esta factura (cuando se cargó). */
  bundledReceipts?: {
    id: string;
    invoiceNumber: string;
    total: Prisma.Decimal;
    amountPaid: Prisma.Decimal;
    status: InvoiceStatusValue;
  }[];
};

/** El local de una factura: el de su contrato, el suyo o el de su venta. */
function invoiceFacilityOf(row: {
  facilityId?: string | null;
  contract?: { unit?: { facility?: { id: string } | null; facilityId?: string } | null } | null;
  productSale?: { facility?: { id: string } | null; facilityId?: string } | null;
}): string | null {
  return (
    row.contract?.unit?.facility?.id ??
    row.contract?.unit?.facilityId ??
    row.facilityId ??
    row.productSale?.facility?.id ??
    row.productSale?.facilityId ??
    null
  );
}

export interface ListFilters {
  status?: InvoiceStatusValue;
  /**
   * Sin los cancelados (borradores descartados y justificantes de fianza
   * anulados). Las anuladas por error y con rectificativa se siguen viendo:
   * son documentos fiscales. Solo si no se pide un estado concreto.
   */
  hideCancelled?: boolean;
  customerId?: string;
  contractId?: string;
  overdue?: boolean;
  /** Primeros pagos sin cobrar (sin número hasta que se pagan) y su fianza. */
  awaitingPayment?: boolean;
  /** Locales a los que el usuario está restringido; null/undefined = todos. */
  facilityScope?: string[] | null;
  /** Local elegido en el selector de la cabecera. */
  facilityId?: string;
  /** Nº de factura o inquilino. */
  search?: string;
  /** Fecha de emisión desde / hasta (AAAA-MM-DD, incluidas). */
  from?: string;
  to?: string;
  type?: InvoiceTypeFilterValue;
  payment?: InvoicePaymentFilterValue;
  sort?: InvoiceSortValue;
  page?: PageRequest;
}

/** Orden de la lista (todos terminan en `id`: el cursor necesita un orden estable). */
const LIST_ORDER: Record<InvoiceSortValue, Prisma.InvoiceOrderByWithRelationInput[]> = {
  newest: [{ createdAt: 'desc' }, { id: 'desc' }],
  oldest: [{ createdAt: 'asc' }, { id: 'asc' }],
  due: [{ dueDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
  amount: [{ total: 'desc' }, { id: 'desc' }],
};

/** Motivo de las rectificativas automáticas por reembolso. */
const REFUND_CREDIT_REASON = 'Reembolso de lo cobrado';

/**
 * Lo que gasta una factura al crearse: si se cancela o se anula, vuelve al
 * contrato (si no, el inquilino perdía su mes gratis o su señal).
 */
export interface ConsumedBenefits {
  /** Un mes gratis de una promoción. */
  freeMonth?: boolean;
  /** Saldo a favor del contrato (la señal de la reserva) descontado. */
  creditCents?: number;
  creditReason?: string | null;
}

/** Dos registros iguales en este margen son un doble clic, no dos cobros. */
const DUPLICATE_WINDOW_MS = 30_000;

/** Un recordatorio por factura y día como mucho. */
const REMINDER_GAP_MS = 24 * 60 * 60 * 1000;

/** Total máximo de una factura (por encima, el importe es un error). */
const MAX_INVOICE_TOTAL_CENTS = 99_999_999_900;

/**
 * Línea de una rectificativa. Con `exact`, sus importes van tal cual (la
 * anulación copia los de la original) en vez de calcularse con el precio.
 */
type RectifyLine = RectifyInvoiceItemInput & {
  exact?: { taxCents: number; totalCents: number };
};

/** Pide el PDF de una factura (lo genera el worker). */
export const INVOICE_PDF_REQUESTED = 'billing.invoice_pdf_requested';
export interface InvoicePdfRequestedPayload {
  tenantId: string;
  invoiceId: string;
  /** Rehacerlo aunque ya exista (se ha pagado, devuelto, corregido…). */
  refresh?: boolean;
}

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly series: InvoiceSeriesService,
    private readonly verifactu: VerifactuService,
    private readonly events: EventEmitter2,
    private readonly verifactuDispatcher: VerifactuDispatcher,
    private readonly verifactuRecords: VerifactuRecordsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly communications: CommunicationsService,
    private readonly goCardlessCharge: GoCardlessChargeService,
    private readonly files: FilesService,
    private readonly invoicingMode: InvoicingModeService,
    private readonly holdedSettings: HoldedSettingsService,
    private readonly holdedSync: HoldedSyncService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async list(tenantId: string, filters: ListFilters): Promise<InvoiceDto[]> {
    const rows = await this.prisma.withTenant(async (tx) => {
      const where = await this.listWhere(tx, filters);
      if (!where) return [];
      return tx.invoice.findMany({
        where,
        // Por fecha de alta: generar el PDF o cobrar no la mueve en la lista.
        orderBy: LIST_ORDER[filters.sort ?? 'newest'],
        ...pageArgs(filters.page),
        include: this.includeRelations(),
      });
    }, tenantId);
    return rows.map((r) => this.toDto(r));
  }

  /** Lo que suman las facturas de la lista con esos filtros (sin las canceladas). */
  async totals(tenantId: string, filters: ListFilters): Promise<InvoiceTotalsDto> {
    return this.prisma.withTenant(async (tx) => {
      const where = await this.listWhere(tx, filters);
      if (!where) return { count: 0, total: 0, pending: 0, collected: 0 };
      const [count, all, open, paid] = await Promise.all([
        tx.invoice.count({ where }),
        tx.invoice.aggregate({
          where: { AND: [where, { status: { not: 'cancelled' } }] },
          _sum: { total: true },
        }),
        tx.invoice.aggregate({
          // También el primer pago sin cobrar (sin número hasta que se paga).
          where: { AND: [where, PAYABLE_INVOICE_WHERE] },
          _sum: { total: true, amountPaid: true },
        }),
        tx.payment.aggregate({
          where: {
            invoice: where,
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
          },
          _sum: { amount: true, refundedAmount: true },
        }),
      ]);
      // «Pendiente de pago» lista solo las facturas: su fianza (que va en el
      // mismo pago) también suma al total y a lo pendiente.
      const deposits = filters.awaitingPayment
        ? await tx.invoice.aggregate({
            where: {
              kind: 'deposit_receipt',
              deletedAt: null,
              ...PAYABLE_INVOICE_WHERE,
              bundledWithInvoice: { is: where },
            },
            _sum: { total: true, amountPaid: true },
          })
        : null;
      const depositTotal = Number(deposits?._sum.total ?? 0);
      const depositPending = deposits
        ? subtractAmounts(deposits._sum.total ?? 0, deposits._sum.amountPaid ?? 0)
        : 0;
      return {
        count,
        total: addAmounts(Number(all._sum.total ?? 0), depositTotal),
        pending: addAmounts(
          subtractAmounts(open._sum.total ?? 0, open._sum.amountPaid ?? 0),
          depositPending,
        ),
        collected: subtractAmounts(paid._sum.amount ?? 0, paid._sum.refundedAmount ?? 0),
      };
    }, tenantId);
  }

  /** Filtros de la lista. null = el usuario no ve ningún local de los pedidos. */
  private async listWhere(
    tx: Prisma.TransactionClient,
    filters: ListFilters,
  ): Promise<Prisma.InvoiceWhereInput | null> {
    const and: Prisma.InvoiceWhereInput[] = [{ deletedAt: null }];
    if (filters.status) and.push({ status: filters.status as InvoiceStatus });
    else if (filters.hideCancelled) {
      and.push({ NOT: { status: 'cancelled', voidedAt: null } });
    }
    if (filters.customerId) and.push({ customerId: filters.customerId });
    if (filters.contractId) and.push({ contractId: filters.contractId });
    // Alcance por local: un usuario restringido solo ve las facturas de contratos
    // de sus locales. Las facturas SIN contrato (F2/ventas de producto) no están
    // ancladas a un local → se incluyen (no son "la caja" de un local ajeno).
    const facility = invoiceFacilityWhere(filters.facilityScope, filters.facilityId);
    if (!facility) return null;
    and.push(facility as Prisma.InvoiceWhereInput);
    // Por palabras: «Ana García» encuentra a quien se llama Ana y se apellida García.
    const words = (filters.search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
    for (const word of words) {
      const q = insensitiveContains(word);
      and.push({
        OR: [
          { invoiceNumber: q },
          { customer: { firstName: q } },
          { customer: { lastName: q } },
          { customer: { companyName: q } },
          // El primer pago aún no tiene número: se encuentra por su contrato.
          { contract: { contractNumber: q } },
        ],
      });
    }
    if (filters.awaitingPayment) {
      // La fianza va dentro de su factura (`bundledDeposit`), no como otra fila.
      and.push({
        status: 'draft',
        issueOnPayment: true,
        kind: 'invoice',
        advanceExpiresAt: null,
      });
    }
    if (filters.overdue) {
      // «Solo vencidas» se suma al estado elegido (antes lo pisaba).
      const tenant = await tx.tenant.findFirst({ select: { timezone: true } });
      and.push(overdueInvoiceWhere(todayInTimezone(tenant?.timezone ?? 'Europe/Madrid')));
    }
    if (filters.from) and.push({ issueDate: { gte: new Date(`${filters.from}T00:00:00Z`) } });
    if (filters.to) and.push({ issueDate: { lte: new Date(`${filters.to}T00:00:00Z`) } });
    if (filters.type === 'deposit') and.push({ kind: 'deposit_receipt' });
    else if (filters.type === 'legacy') and.push({ kind: 'legacy_balance' });
    else if (filters.type === 'R') {
      and.push({ kind: 'invoice', invoiceType: { in: ['R1', 'R2', 'R3', 'R4', 'R5'] } });
    } else if (filters.type) and.push({ kind: 'invoice', invoiceType: filters.type });
    if (filters.payment === 'none') {
      // Pendiente y sin forma de pago guardada: habrá que cobrarla a mano.
      and.push({
        status: { in: ['issued', 'overdue'] },
        customer: {
          paymentMethods: { none: { deletedAt: null, type: { in: ['card', 'sepa_debit'] } } },
          sepaMandates: { none: CHARGEABLE_MANDATE_WHERE },
        },
      });
    } else if (filters.payment) {
      and.push({
        payments: {
          some: {
            methodType: filters.payment,
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
          },
        },
      });
    }
    return { AND: and };
  }

  async detail(tenantId: string, id: string, facilityScope?: string[] | null): Promise<InvoiceDto> {
    return this.toDto(await this.findOrThrow(tenantId, id, facilityScope));
  }

  /**
   * URL firmada de corta duración para descargar el PDF (staff). El
   * `pdf_url` guardado es una URL PERMANENTE sin firmar sobre un bucket
   * privado (`invoices`) — nunca se expone tal cual; se firma bajo demanda.
   */
  async getSignedPdfUrl(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<SignedDownloadDto> {
    const row = await this.findOrThrow(tenantId, id, facilityScope);
    const url = row.pdfUrl
      ? await this.files.presignFromPublicUrl('invoices', row.pdfUrl, 300)
      : null;
    if (!url) {
      throw new NotFoundException({
        code: 'pdf_not_available',
        message: 'Aún no hay un PDF generado',
      });
    }
    return { url };
  }

  async create(args: {
    tenantId: string;
    userId: string | null;
    input: CreateInvoiceInput;
    meta: RequestMeta;
    /**
     * Emisor (plan Administrador). Sin indicar, el del contrato (si lo hay).
     * Uso interno: el recargo por mora lo emite el emisor de la vencida.
     */
    ownerId?: string | null;
    /** Alcance por local de quien la crea desde el panel. */
    facilityScope?: string[] | null;
    /** Uso interno: lo que gasta (mes gratis, señal), para devolverlo si se cancela. */
    consumedBenefits?: ConsumedBenefits;
    /**
     * Uso interno: borrador que se emite al cobrarse (primera factura de una
     * reserva online). Hasta entonces no tiene número ni registro Veri*Factu.
     */
    issueOnPayment?: boolean;
    /** Uso interno: pago por adelantado; sin cobrar a esa hora, se descarta. */
    advanceExpiresAt?: Date;
    /**
     * Uso interno: comprobaciones y cambios que van en la misma transacción que
     * la factura (la mensual bloquea el contrato). Si lanza, no se crea nada.
     */
    guard?: (tx: Prisma.TransactionClient) => Promise<void>;
    /** Uso interno: lo que tiene que quedar guardado con la factura o no quedar. */
    onCreated?: (
      tx: Prisma.TransactionClient,
      invoice: { id: string; total: Prisma.Decimal },
    ) => Promise<void>;
    /** Uso interno: cobro de la suscripción que factura (único: no hay dos). */
    platformPaymentId?: string;
  }): Promise<InvoiceDto> {
    const invoiceType: 'F1' | 'F2' = args.input.invoiceType ?? 'F1';
    const { subtotal, taxAmount, total } = this.computeTotals(args.input.items);

    // Validacion F1 vs F2 (RD 1619/2012 art. 4 + 7).
    if (invoiceType === 'F1') {
      if (!args.input.customerId) {
        throw new BadRequestException({
          code: 'customer_required',
          message: 'En F1 el cliente es obligatorio',
        });
      }
    } else {
      this.assertSimplifiedLimit(total, args.input.simplifiedJustification !== undefined);
    }

    const created = await this.prisma
      .withTenant(async (tx) => {
        if (args.input.customerId) {
          const customer = await tx.customer.findFirst({
            where: {
              id: args.input.customerId,
              deletedAt: null,
              // Quien solo ve unos locales no factura a inquilinos de otros.
              ...customerScopeWhere(args.facilityScope ?? null),
            },
          });
          if (!customer) {
            throw new NotFoundException({
              code: 'customer_not_found',
              message: 'Inquilino no encontrado',
            });
          }
        }
        // Emisor: el propietario del contrato (plan Administrador) o el tenant.
        let ownerId: string | null = args.ownerId ?? null;
        if (args.input.contractId) {
          const contract = await tx.contract.findFirst({
            where: { id: args.input.contractId, deletedAt: null },
            select: { ownerId: true, customerId: true, unit: { select: { facilityId: true } } },
          });
          if (!contract) {
            throw new NotFoundException({
              code: 'contract_not_found',
              message: 'Contrato no encontrado',
            });
          }
          if (args.input.customerId && contract.customerId !== args.input.customerId) {
            throw new BadRequestException({
              code: 'contract_customer_mismatch',
              message: 'Ese contrato es de otro inquilino',
            });
          }
          if (args.facilityScope)
            assertFacilityAllowed(args.facilityScope, contract.unit.facilityId);
          if (args.ownerId === undefined) ownerId = contract.ownerId;
        }
        // Sin contrato, la factura lleva su local: el indicado o, si no, el
        // único del negocio (o de quien la crea). Con contrato, el de su trastero.
        const facilityId = args.input.contractId
          ? null
          : await this.resolveInvoiceFacility(
              tx,
              args.input.facilityId,
              args.facilityScope ?? null,
            );
        let series = args.input.seriesId
          ? await tx.invoiceSeries.findUniqueOrThrow({ where: { id: args.input.seriesId } })
          : ownerId
            ? await this.series.ownerSeries(tx, args.tenantId, ownerId)
            : await tx.invoiceSeries.findFirst({
                where: { isDefault: true, isActive: true, ownerId: null },
              });
        // Los procesos automáticos (recurrente, reserva online…) pasan la
        // serie por defecto del tenant: para un propietario va a la suya.
        if (ownerId && series && series.ownerId === null && series.isDefault) {
          series = await this.series.ownerSeries(tx, args.tenantId, ownerId);
        }
        if (series && series.ownerId !== ownerId) {
          throw new BadRequestException({
            code: 'series_owner_mismatch',
            message: ownerId
              ? 'Esta factura la emite el propietario del contrato: usa su serie'
              : 'Esa serie es de un propietario; elige una serie de tu empresa',
          });
        }
        if (!series) {
          throw new BadRequestException({
            code: 'no_default_series',
            message: 'No hay serie por defecto configurada',
          });
        }
        if (args.input.issueDate) await this.assertNotFuture(tx, new Date(args.input.issueDate));
        await args.guard?.(tx);
        // En draft NO se asigna invoiceNumber; se asigna al issue.
        const placeholderNumber = draftPlaceholderNumber();
        const baseNotes = args.input.notes?.trim();
        const row = await tx.invoice.create({
          data: {
            tenantId: args.tenantId,
            ...(args.input.customerId ? { customerId: args.input.customerId } : {}),
            ...(args.input.contractId ? { contractId: args.input.contractId } : {}),
            ...(facilityId ? { facilityId } : {}),
            ...(ownerId ? { ownerId } : {}),
            seriesId: series.id,
            sequenceNumber: 0,
            invoiceNumber: placeholderNumber,
            status: 'draft',
            invoiceType,
            ...(args.input.issueDate ? { issueDate: new Date(args.input.issueDate) } : {}),
            ...(args.input.dueDate ? { dueDate: new Date(args.input.dueDate) } : {}),
            ...(args.input.periodStart ? { periodStart: new Date(args.input.periodStart) } : {}),
            ...(args.input.periodEnd ? { periodEnd: new Date(args.input.periodEnd) } : {}),
            subtotal,
            taxAmount,
            total,
            notes: baseNotes || null,
            internalNotes: args.input.internalNotes?.trim() || null,
            ...(invoiceType === 'F2' && args.input.simplifiedJustification
              ? { simplifiedJustification: args.input.simplifiedJustification }
              : {}),
            verifactuMode: args.input.verifactuMode,
            ...(args.consumedBenefits
              ? { consumedBenefits: args.consumedBenefits as Prisma.InputJsonValue }
              : {}),
            ...(args.issueOnPayment ? { issueOnPayment: true } : {}),
            ...(args.advanceExpiresAt ? { advanceExpiresAt: args.advanceExpiresAt } : {}),
            ...(args.platformPaymentId ? { platformPaymentId: args.platformPaymentId } : {}),
            items: {
              create: args.input.items.map((item, idx) =>
                this.toItemCreateData(item, args.tenantId, idx),
              ),
            },
          },
          include: this.includeRelations(),
        });
        await args.onCreated?.(tx, row);
        return row;
      }, args.tenantId)
      .catch((err: unknown) => {
        // Índice parcial invoices_recurring_period_unique: ya existe una F1 viva
        // para este contrato+periodo → 409 legible en vez de un 500.
        if (isUniqueViolation(err)) {
          throw new ConflictException({
            code: 'duplicate_period_invoice',
            message: 'Ya existe una factura para este contrato y periodo',
          });
        }
        throw err;
      });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.created',
      entityType: 'Invoice',
      entityId: created.id,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(created);
  }

  /**
   * Local de una factura sin contrato. null = de toda la empresa (pedido así o
   * con varios locales y sin indicar ninguno).
   */
  private async resolveInvoiceFacility(
    tx: Prisma.TransactionClient,
    requested: string | null | undefined,
    scope: string[] | null,
  ): Promise<string | null> {
    if (requested === null) return null;
    if (requested) {
      const facility = await tx.facility.findFirst({
        where: { id: requested, deletedAt: null },
        select: { id: true },
      });
      if (!facility) {
        throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
      }
      if (scope) assertFacilityAllowed(scope, facility.id);
      return facility.id;
    }
    if (scope?.length === 1) return scope[0]!;
    const facilities = await tx.facility.findMany({
      where: { deletedAt: null },
      select: { id: true },
      take: 2,
    });
    return facilities.length === 1 ? facilities[0]!.id : null;
  }

  async update(args: {
    tenantId: string;
    userId: string;
    invoiceId: string;
    facilityScope?: string[] | null;
    input: UpdateInvoiceInput;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    if (existing.status !== 'draft' && args.input.items !== undefined) {
      throw new BadRequestException({
        code: 'invoice_not_editable',
        message: 'Las líneas solo se cambian en un borrador',
      });
    }
    // Una simplificada editada sigue dentro de su límite.
    if (args.input.items !== undefined && existing.invoiceType === 'F2') {
      this.assertSimplifiedLimit(
        this.computeTotals(args.input.items).total,
        existing.simplifiedJustification !== null,
      );
    }
    // Las notas salen en la factura: emitida, su texto ya no cambia.
    const notes = args.input.notes === undefined ? undefined : args.input.notes.trim() || null;
    if (existing.status !== 'draft' && notes !== undefined && notes !== existing.notes) {
      throw new BadRequestException({
        code: 'invoice_notes_locked',
        message:
          'Las notas de una factura emitida no se cambian; usa las notas internas, que no salen en ella.',
      });
    }
    // Vencimiento de una factura ya emitida: solo si se está cobrando, y con
    // motivo (queda en el registro de actividad).
    const dueChange = existing.status !== 'draft' && args.input.dueDate !== undefined;
    if (dueChange) {
      if (existing.status !== 'issued' && existing.status !== 'overdue') {
        throw new BadRequestException({
          code: 'invoice_not_editable',
          message: 'Solo se cambia el vencimiento de una factura pendiente de pago',
        });
      }
      if (!args.input.dueDate) {
        throw new BadRequestException({
          code: 'due_date_required',
          message: 'Indica la nueva fecha de vencimiento',
        });
      }
      if (!args.input.dueDateReason?.trim()) {
        throw new BadRequestException({
          code: 'due_date_reason_required',
          message: 'Indica por qué cambia el vencimiento',
        });
      }
      if (existing.issueDate && args.input.dueDate < ymd(existing.issueDate)) {
        throw new BadRequestException({
          code: 'due_date_before_issue',
          message: 'El vencimiento no puede ser anterior a la fecha de emisión',
        });
      }
    }
    const updated = await this.prisma.withTenant(async (tx) => {
      const data: Prisma.InvoiceUpdateInput = {};
      if (args.input.dueDate !== undefined) {
        data.dueDate = args.input.dueDate ? new Date(args.input.dueDate) : null;
      }
      if (dueChange && existing.status === 'overdue') {
        const tenant = await tx.tenant.findFirst({ select: { timezone: true } });
        const today = todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
        // Aplazada a una fecha que aún no ha llegado: deja de estar vencida y
        // los avisos que quedaban por mandar se cancelan (si vuelve a vencer,
        // el escalado empieza desde la fecha nueva).
        if (new Date(args.input.dueDate as string) >= today) {
          data.status = 'issued';
          await tx.dunningAction.updateMany({
            where: { invoiceId: args.invoiceId, status: 'scheduled', supersededAt: null },
            data: { status: 'cancelled', notes: 'Vencimiento aplazado' },
          });
        }
      }
      if (notes !== undefined && existing.status === 'draft') {
        data.notes = notes;
      }
      if (args.input.internalNotes !== undefined) {
        data.internalNotes = args.input.internalNotes.trim() || null;
      }
      if (args.input.items !== undefined) {
        const totals = this.computeTotals(args.input.items);
        data.subtotal = totals.subtotal;
        data.taxAmount = totals.taxAmount;
        data.total = totals.total;
        await tx.invoiceItem.deleteMany({ where: { invoiceId: args.invoiceId } });
        await tx.invoiceItem.createMany({
          data: args.input.items.map((item, idx) => ({
            ...this.toItemCreateData(item, args.tenantId, idx),
            invoiceId: args.invoiceId,
          })),
        });
      }
      return tx.invoice.update({
        where: { id: args.invoiceId },
        data,
        include: this.includeRelations(),
      });
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: dueChange ? 'invoice.due_date_changed' : 'invoice.updated',
      entityType: 'Invoice',
      entityId: args.invoiceId,
      ...(dueChange
        ? {
            changes: {
              from: existing.dueDate ? ymd(existing.dueDate) : null,
              to: args.input.dueDate ?? null,
              reason: args.input.dueDateReason?.trim() ?? null,
            },
          }
        : {}),
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /** Hoy en la zona del negocio, para una fecha de emisión. */
  private async tenantDay(tx: Prisma.TransactionClient): Promise<Date> {
    const tenant = await tx.tenant.findFirst({ select: { timezone: true } });
    return todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
  }

  /** Factura simplificada: hasta 400 €, o hasta 3.000 € con un motivo (RD 1619/2012). */
  private assertSimplifiedLimit(total: number, justified: boolean): void {
    const limit = justified ? 3000 : 400;
    if (!isGreaterThan(total, limit)) return;
    throw new BadRequestException({
      code: 'f2_amount_limit_exceeded',
      message: justified
        ? `El total ${total.toFixed(2)} € supera el límite de una factura simplificada con motivo (3.000 €)`
        : `El total ${total.toFixed(2)} € supera el límite de una factura simplificada (400 €). Indica un motivo para llegar a 3.000 €.`,
    });
  }

  /**
   * Emite la factura: asigna numero secuencial, calcula hash Verifactu
   * encadenado, marca `status = issued`, dispara envio AEAT (stub en
   * Fase 4). Todo en una transaccion.
   */
  /**
   * Antes de cobrar un borrador que se emite al pagarse: si después no se
   * pudiera emitir (faltan datos fiscales, NIF, certificado, fecha…), el dinero
   * quedaría cobrado sin factura. Lanza el mismo error que `issue`.
   */
  async assertCanIssue(tenantId: string, invoiceId: string): Promise<void> {
    const existing = await this.findOrThrow(tenantId, invoiceId);
    if (existing.status !== 'draft') return;
    await this.prisma.withTenant(async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: {
          taxId: true,
          billingLegalName: true,
          billingAddress: true,
          billingPostalCode: true,
          billingCity: true,
          verifactuEnabled: true,
          timezone: true,
        },
      });
      await this.assertIssuerReady(tx, existing, tenant);
      const issueDate = this.issueDateOf(existing, tenant.timezone);
      await this.assertIssueDateAllowed(tx, issueDate);
      const mode = existing.ownerId ? 'app' : await this.invoicingMode.current(tx, tenantId);
      if (mode !== 'app') return;
      await this.series.assertActive(tx, existing.seriesId);
      await this.assertAfterLastInSeries(tx, existing.seriesId, issueDate);
    }, tenantId);
  }

  /**
   * Fecha con la que se emite: la elegida al crear el borrador o, si no, hoy en
   * la zona del tenant (en UTC, a las 00:30 del día 1 la factura caía en el mes
   * —o trimestre— anterior). Lo que se emite al cobrarse lleva siempre la fecha
   * de hoy, aunque un intento anterior dejara otra; con el documento ya creado
   * en Holded, la suya.
   */
  private issueDateOf(
    invoice: { issueDate: Date | null; issueOnPayment: boolean; holdedDocumentId: string | null },
    timezone: string,
  ): Date {
    const stored = invoice.issueOnPayment && !invoice.holdedDocumentId ? null : invoice.issueDate;
    return stored ?? todayInTimezone(timezone);
  }

  /**
   * Una factura con fecha futura pasaría la serie a esa fecha y no se podría
   * emitir ninguna otra hasta que llegara.
   */
  private async assertNotFuture(tx: Prisma.TransactionClient, date: Date): Promise<void> {
    const tenant = await tx.tenant.findFirst({ select: { timezone: true } });
    const today = todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
    if (ymd(date) <= ymd(today)) return;
    throw new BadRequestException({
      code: 'issue_date_in_future',
      message: `La fecha de emisión (${ymd(date)}) no puede ser posterior a hoy`,
    });
  }

  /** Ni futura ni dentro de un trimestre cerrado en Fiscalidad. */
  private async assertIssueDateAllowed(tx: Prisma.TransactionClient, date: Date): Promise<void> {
    await this.assertNotFuture(tx, date);
    await assertFiscalPeriodOpen(tx, [date], 'una factura con fecha de ese trimestre', 'emitir');
  }

  /**
   * La numeración va en orden de fecha: no se emite con una fecha anterior a la
   * última factura de la serie. Las anuladas por error no cuentan (si no, una
   * emitida con la fecha equivocada bloquearía la serie aunque se anulara).
   */
  private async assertAfterLastInSeries(
    tx: Prisma.TransactionClient,
    seriesId: string,
    issueDate: Date,
  ): Promise<void> {
    const last = await tx.invoice.findFirst({
      where: { seriesId, sequenceNumber: { gt: 0 }, issueDate: { not: null }, voidedAt: null },
      orderBy: { issueDate: 'desc' },
      select: { issueDate: true, invoiceNumber: true },
    });
    if (!last?.issueDate || issueDate >= last.issueDate) return;
    throw new BadRequestException({
      code: 'issue_date_before_last',
      message: `La fecha de emisión no puede ser anterior a la de la última factura de la serie (${last.invoiceNumber}, ${ymd(last.issueDate)})`,
    });
  }

  /**
   * Emite el borrador «pendiente de pago» al recibirse su cobro (primera
   * factura de una reserva online). No hace nada si ya está emitida o no es de
   * ese tipo: varios caminos de cobro pueden llamarlo para la misma factura.
   */
  async issueOnPaymentReceived(args: {
    tenantId: string;
    invoiceId: string;
    userId?: string | null;
    silentPaidEvent?: boolean;
  }): Promise<void> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: { id: args.invoiceId, deletedAt: null },
          select: { status: true, issueOnPayment: true, kind: true },
        }),
      args.tenantId,
    );
    if (!row || row.status !== 'draft' || !row.issueOnPayment) return;
    // El justificante de fianza no se emite: pasa a cobrable.
    if (row.kind === 'deposit_receipt') {
      await this.releasePendingReceipts(args.tenantId, { id: args.invoiceId });
      return;
    }
    try {
      await this.issue({
        tenantId: args.tenantId,
        userId: args.userId ?? null,
        invoiceId: args.invoiceId,
        meta: {},
        settleZero: false,
        ...(args.silentPaidEvent ? { silentPaidEvent: true } : {}),
      });
    } catch (err) {
      // Otro cobro la emitió a la vez: ya está.
      const code = (err as { response?: { code?: string } })?.response?.code;
      if (code === 'invoice_already_issued' || code === 'invalid_invoice_transition') return;
      throw err;
    }
  }

  async issue(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
    /** Rectificativa ya creada por el tenant en Holded (modo Holded): se enlaza. */
    holdedDocument?: { documentId: string; number: string };
    /**
     * Una factura de 0 € queda saldada al emitirse. La primera factura de un
     * contrato lo hace ella misma después de crear el justificante de fianza
     * (el acceso espera a que se pague la fianza).
     */
    settleZero?: boolean;
    /** Ya cobrada al emitirse: el aviso de pagada lo da quien reparte el cobro. */
    silentPaidEvent?: boolean;
    /**
     * Uso interno: cambios que van en la misma transacción que la emisión (el
     * traspaso del cobro a una sustitutiva). Con el borrador ya bloqueado; si
     * lanza, no se emite nada.
     */
    beforeIssue?: (tx: Prisma.TransactionClient) => Promise<void>;
  }): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    if (existing.kind === 'legacy_balance') {
      throw new BadRequestException({
        code: 'legacy_balance_not_issuable',
        message: 'Un saldo del sistema anterior no se emite: ya está pendiente de cobro',
      });
    }
    if (existing.kind === 'deposit_receipt') {
      throw new BadRequestException({
        code: 'invoice_already_issued',
        message: 'Un justificante de fianza no se emite: ya está disponible para cobrar',
      });
    }
    this.assertTransition(existing.status as InvoiceStatusValue, 'issued');
    if (existing.invoiceType === 'F2') {
      this.assertSimplifiedLimit(Number(existing.total), existing.simplifiedJustification !== null);
    }

    // Modo Holded: Holded numera la factura y la registra en Veri*Factu. Se
    // emite allí primero (fuera de la transacción: es una llamada externa) y
    // luego se guarda aquí con su número.
    // Las facturas de un propietario (plan Administrador) se emiten siempre
    // aquí: la cuenta de Holded es la del tenant (otro NIF).
    const mode = existing.ownerId
      ? 'app'
      : await this.prisma.withTenant(
          (tx) => this.invoicingMode.current(tx, args.tenantId),
          args.tenantId,
        );
    if (mode === 'holded' && existing.rectifiesInvoiceId && !args.holdedDocument) {
      // La API de Holded no permite indicar qué factura rectifica: la
      // rectificativa la hace el tenant en Holded desde la original y luego se
      // enlaza aquí (`linkHoldedCreditNote`). Hasta entonces queda pendiente.
      return this.awaitHoldedCreditNote(args.tenantId, existing);
    }
    const fromHolded =
      mode === 'holded'
        ? (args.holdedDocument ?? (await this.issueInHolded(args.tenantId, existing)))
        : null;

    let compensatedOriginal: {
      id: string;
      invoiceNumber: string;
      customerId: string | null;
      total: number;
      fullyPaid: boolean;
    } | null = null;
    // A 0 € no hay nada que cobrar: queda saldada (sin correo de «nueva factura»).
    const settledZero = toCents(Number(existing.total)) === 0 && args.settleZero !== false;
    let prepaid = false;
    const updated = await this.prisma.withTenant(async (tx) => {
      // Dos «Emitir» a la vez (doble clic, lote + emisión automática): la fila
      // bloqueada serializa y el segundo ve la factura ya emitida → 409, en vez
      // de reservar otro número (hueco en la serie) y enviarla dos veces a la AEAT.
      await lockInvoiceRow(tx, args.invoiceId);
      const fresh = await tx.invoice.findUnique({
        where: { id: args.invoiceId },
        select: {
          status: true,
          issueDate: true,
          issueOnPayment: true,
          holdedDocumentId: true,
          amountPaid: true,
        },
      });
      if (fresh?.status !== 'draft') {
        throw new ConflictException({
          code: 'invoice_already_issued',
          message: 'La factura ya se ha emitido',
        });
      }
      if (args.beforeIssue) {
        await args.beforeIssue(tx);
        const after = await tx.invoice.findUniqueOrThrow({
          where: { id: args.invoiceId },
          select: { amountPaid: true },
        });
        // El cobro traspasado cuenta como ya cobrado.
        fresh.amountPaid = after.amountPaid;
      }
      if (existing.rectifiesInvoiceId) {
        const method = (existing.correctionMethod ?? 'by_differences') as CorrectionMethodValue;
        await this.assertRectificationLimits(tx, {
          originalId: existing.rectifiesInvoiceId,
          selfId: existing.id,
          total: Number(existing.total),
          method,
        });
        if (method === 'by_substitution') {
          // La sustituida deja de cobrarse: la sustitutiva es la que vale.
          await tx.invoice.updateMany({
            where: { id: existing.rectifiesInvoiceId, status: { in: ['issued', 'overdue'] } },
            data: { status: 'rectified', cancelledAt: new Date() },
          });
        }
      }
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: args.tenantId },
        select: {
          taxId: true,
          timezone: true,
          invoiceDueDays: true,
          billingLegalName: true,
          billingAddress: true,
          billingPostalCode: true,
          billingCity: true,
          verifactuEnabled: true,
        },
      });
      // Plazo de pago: el del inquilino si tiene uno propio; si no, el del negocio.
      const customerDays = existing.customerId
        ? ((
            await tx.customer.findUnique({
              where: { id: existing.customerId },
              select: { invoiceDueDays: true },
            })
          )?.invoiceDueDays ?? null)
        : null;
      const dueDays = customerDays ?? tenant.invoiceDueDays;
      const issueDate = this.issueDateOf(fresh, tenant.timezone);
      // Lo que ya numeró Holded se comprobó antes de crearlo allí: ahora solo
      // queda anotarlo.
      if (!fromHolded || args.holdedDocument) await this.assertIssueDateAllowed(tx, issueDate);
      const total = Number(existing.total);
      // Rectificativa de abono: no se cobra ni se reclama (queda saldada al
      // emitirse; el dinero, si lo hay, se devuelve aparte).
      const isCredit = total < 0;
      // Borrador que se emite al cobrarse y cuyo cobro ya entró (la emisión
      // falló al cobrar y se hace después): queda pagada.
      prepaid = !isCredit && total > 0 && toCents(fresh.amountPaid) >= toCents(total);
      const settled = isCredit || settledZero;

      if (fromHolded) {
        // Emitida en Holded: su número y su registro en Veri*Factu son los de
        // Holded; aquí no hay huella ni envío a la AEAT.
        const holdedRow = await tx.invoice.update({
          where: { id: args.invoiceId },
          data: {
            status: settled || prepaid ? 'paid' : 'issued',
            invoiceNumber: fromHolded.number,
            issueDate,
            dueDate: settled
              ? null
              : (existing.dueDate ?? this.computeDefaultDueDate(issueDate, dueDays)),
            ...(settled ? { amountPaid: total, paidAt: new Date() } : {}),
            ...(prepaid ? { paidAt: new Date() } : {}),
            issuedBy: 'holded',
            ...(await frozenParties(tx, {
              tenantId: args.tenantId,
              ownerId: existing.ownerId,
              customerId: existing.customerId,
            })),
            holdedDocumentId: fromHolded.documentId,
            holdedSyncState: null,
            holdedSyncStartedAt: null,
          },
          include: this.includeRelations(),
        });
        const holdedWithheld =
          settled || prepaid ? holdedRow : await this.applyDiscounts(tx, args.tenantId, holdedRow);
        if (!settled && holdedWithheld.status === 'paid' && toCents(fresh.amountPaid) > 0) {
          prepaid = true;
        }
        if (isCredit && existing.rectifiesInvoiceId) {
          compensatedOriginal = await this.compensateWithCredit(tx, {
            tenantId: args.tenantId,
            originalId: existing.rectifiesInvoiceId,
            creditCents: -toCents(total),
            creditNumber: fromHolded.number,
          });
        }
        return holdedWithheld;
      }

      const { sequenceNumber, series } = await this.series.reserveNextNumber(
        tx,
        existing.seriesId,
        issueDate.getUTCFullYear(),
      );
      // La numeración va en orden de fecha: no se emite con una fecha anterior
      // a la última factura de la serie (la serie ya está bloqueada).
      await this.assertAfterLastInSeries(tx, existing.seriesId, issueDate);
      const invoiceNumber = this.series.formatInvoiceNumber(series, sequenceNumber, issueDate);
      const dueDate = existing.dueDate ?? this.computeDefaultDueDate(issueDate, dueDays);

      // Veri*Factu (si el negocio lo tiene activado): huella oficial encadenada
      // con el último registro del emisor (el propietario en el plan
      // Administrador; si no, el tenant), QR y envío a la AEAT. Apagado, la
      // factura se emite sin nada de eso.
      const verifactuOn = tenant.verifactuEnabled;
      const { emitterTaxId } = await this.assertIssuerReady(tx, existing, tenant);
      const record = verifactuOn
        ? await (async () => {
            // Su registro de alta, encadenado con el último del emisor y
            // guardado tal como se envía.
            const chain = await this.verifactuRecords.createAlta(tx, {
              tenantId: args.tenantId,
              invoiceId: args.invoiceId,
              ownerId: existing.ownerId ?? null,
              invoiceNumber,
              issueDate,
              userId: args.userId,
            });
            const qrCodeUrl = await this.verifactu.buildQrDataUrl({
              tenantTaxId: emitterTaxId || 'PENDIENTE',
              invoiceNumber,
              issueDate,
              total,
            });
            return {
              hash: chain.hash,
              previousHash: chain.previousHash,
              previousInvoiceId: chain.previousInvoiceId,
              chainSeq: chain.chainSeq,
              aeatRecordTimestamp: chain.recordTimestamp,
              qrCodeUrl,
              aeatStatus: 'pending' as const,
            };
          })()
        : {};

      const issuedRow = await tx.invoice
        .update({
          where: { id: args.invoiceId },
          data: {
            status: settled || prepaid ? 'paid' : 'issued',
            invoiceNumber,
            sequenceNumber,
            issueDate,
            dueDate: settled ? null : dueDate,
            ...(settled ? { amountPaid: total, paidAt: new Date() } : {}),
            ...(prepaid ? { paidAt: new Date() } : {}),
            ...(await frozenParties(tx, {
              tenantId: args.tenantId,
              ownerId: existing.ownerId,
              customerId: existing.customerId,
            })),
            ...record,
          },
          include: this.includeRelations(),
        })
        .catch((err: unknown) => {
          // El número ya existe (otra serie con el mismo prefijo, de antes de
          // impedirlo): un 409 claro en vez de un error interno.
          if (isUniqueViolation(err)) {
            throw new ConflictException({
              code: 'invoice_number_taken',
              message: `Ya hay una factura con el número ${invoiceNumber}: otra serie usa el mismo prefijo (${series.prefix}). Cambia el prefijo de una de las dos en Configuración → Facturación.`,
            });
          }
          throw err;
        });
      // Retención de IRPF del contrato (si el inquilino la practica) y, después,
      // su saldo a favor (una devolución que se quedó para la próxima factura).
      const row =
        settled || prepaid ? issuedRow : await this.applyDiscounts(tx, args.tenantId, issuedRow);
      if (!settled && row.status === 'paid' && toCents(fresh.amountPaid) > 0) prepaid = true;
      // Un abono por diferencias sobre una factura con importe pendiente lo
      // compensa: la original deja de reclamar lo abonado.
      if (
        isCredit &&
        existing.rectifiesInvoiceId &&
        (existing.correctionMethod ?? 'by_differences') === 'by_differences'
      ) {
        compensatedOriginal = await this.compensateWithCredit(tx, {
          tenantId: args.tenantId,
          originalId: existing.rectifiesInvoiceId,
          creditCents: -toCents(total),
          creditNumber: invoiceNumber,
        });
      }
      return row;
    }, args.tenantId);
    // (Asignado dentro de la transacción: TS no lo ve y lo estrecha a null.)
    const comp = compensatedOriginal as {
      id: string;
      invoiceNumber: string;
      customerId: string | null;
      total: number;
      fullyPaid: boolean;
    } | null;
    if (
      !settledZero &&
      !prepaid &&
      toCents(Number(existing.total)) > 0 &&
      updated.status === 'paid'
    ) {
      // Saldada entera con el saldo a favor del inquilino: como pagada, sin el
      // correo de «pago recibido» (no ha pagado nada ahora).
      this.events.emit(DOMAIN_EVENTS.invoice_paid, {
        tenantId: args.tenantId,
        entityType: 'invoice',
        entityId: updated.id,
        customerId: updated.customerId,
        recipientEmail: null,
        scope: {
          invoice: {
            number: updated.invoiceNumber,
            total: Number(updated.total).toFixed(2),
            paidAt: new Date().toISOString(),
            compensated: true,
          },
        },
      } satisfies DomainEventPayload);
    }
    if (prepaid && updated.status === 'paid' && !args.silentPaidEvent) {
      // El cobro ya había entrado (la emisión falló al cobrar): ahora sí es una
      // factura pagada, con su correo de «pago recibido» y el acceso.
      const customer = updated.customerId
        ? await this.prisma.withTenant(
            (tx) =>
              tx.customer.findUnique({
                where: { id: updated.customerId! },
                select: { email: true },
              }),
            args.tenantId,
          )
        : null;
      this.events.emit(DOMAIN_EVENTS.invoice_paid, {
        tenantId: args.tenantId,
        entityType: 'invoice',
        entityId: updated.id,
        customerId: updated.customerId,
        recipientEmail: customer?.email ?? null,
        scope: {
          invoice: {
            number: updated.invoiceNumber,
            total: Number(updated.total).toFixed(2),
            paidAt: new Date().toISOString(),
          },
        },
      } satisfies DomainEventPayload);
    }
    if (settledZero && updated.status === 'paid') {
      // Saldada sin cobro: avisa como pagada (devuelve el acceso, cierra el
      // escalado) pero sin el correo de «pago recibido».
      this.events.emit(DOMAIN_EVENTS.invoice_paid, {
        tenantId: args.tenantId,
        entityType: 'invoice',
        entityId: updated.id,
        customerId: updated.customerId,
        recipientEmail: null,
        scope: {
          invoice: {
            number: updated.invoiceNumber,
            total: '0.00',
            paidAt: new Date().toISOString(),
            compensated: true,
          },
        },
      } satisfies DomainEventPayload);
    }
    if (comp?.fullyPaid) {
      this.events.emit(DOMAIN_EVENTS.invoice_paid, {
        tenantId: args.tenantId,
        entityType: 'invoice',
        entityId: comp.id,
        customerId: comp.customerId,
        recipientEmail: null,
        scope: {
          invoice: {
            number: comp.invoiceNumber,
            total: comp.total.toFixed(2),
            paidAt: new Date().toISOString(),
            // Saldada con un abono, no con un cobro (sin aviso de «pago recibido»).
            compensated: true,
          },
        },
      } satisfies DomainEventPayload);
    }

    // Envío a la AEAT en segundo plano (VerifactuProcessor): sale con el
    // siguiente envío de su emisor, junto con lo que se emita mientras la
    // AEAT pide esperar. Sin huella no es un registro de Veri*Factu (negocio
    // sin activarlo).
    if (!fromHolded && updated.hash) {
      await this.verifactuDispatcher.schedule(args.tenantId, existing.ownerId ?? null);
    }

    // La fianza que va con ella (reserva online) pasa a cobrable a la vez.
    await this.releasePendingReceipts(args.tenantId, { bundledWithInvoiceId: updated.id });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.issued',
      entityType: 'Invoice',
      entityId: updated.id,
      changes: { invoiceNumber: updated.invoiceNumber, total: Number(updated.total) },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    // Evento de dominio: dispara automations, webhooks salientes
    // (invoice.issued) y el auto-charge opt-in del tenant.
    const issuedPayload: DomainEventPayload = {
      tenantId: args.tenantId,
      entityType: 'invoice',
      entityId: updated.id,
      customerId: updated.customerId,
      recipientEmail: null,
      scope: {
        invoice: {
          number: updated.invoiceNumber,
          total: Number(updated.total).toFixed(2),
          issueDate: updated.issueDate ? updated.issueDate.toISOString() : null,
        },
      },
    };
    this.events.emit(DOMAIN_EVENTS.invoice_issued, issuedPayload);
    // El PDF se genera solo (en el worker): sale en el correo y en el área de clientes.
    this.events.emit(INVOICE_PDF_REQUESTED, {
      tenantId: args.tenantId,
      invoiceId: updated.id,
    } satisfies InvoicePdfRequestedPayload);
    if (existing.rectifiesInvoiceId && existing.correctionMethod === 'by_substitution') {
      // La sustituida deja de valer (copia contable de Holded).
      this.events.emit(DOMAIN_EVENTS.invoice_cancelled, {
        tenantId: args.tenantId,
        invoiceId: existing.rectifiesInvoiceId,
      } satisfies InvoiceCancelledPayload);
      this.events.emit(DOMAIN_EVENTS.invoice_voided, {
        tenantId: args.tenantId,
        invoiceId: existing.rectifiesInvoiceId,
      } satisfies InvoiceVoidedPayload);
    }
    return this.toDto(await this.findOrThrow(args.tenantId, updated.id));
  }

  /**
   * Rectificativa en modo Holded: queda en borrador «pendiente de hacer en
   * Holded». Sale en Ajustes → Facturación → Holded para enlazarla.
   */
  private async awaitHoldedCreditNote(
    tenantId: string,
    existing: InvoiceWithRelations,
  ): Promise<InvoiceDto> {
    if (existing.correctionMethod === 'by_substitution') {
      throw new BadRequestException({
        code: 'holded_substitution_not_supported',
        message:
          'Con Holded como sistema de facturación, rectifica por diferencias (Holded no emite sustitutivas desde la app)',
      });
    }
    await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, existing.id);
      if (existing.rectifiesInvoiceId) {
        await this.assertRectificationLimits(tx, {
          originalId: existing.rectifiesInvoiceId,
          selfId: existing.id,
          total: Number(existing.total),
          method: 'by_differences',
        });
      }
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { timezone: true },
      });
      await this.assertIssueDateAllowed(tx, this.issueDateOf(existing, tenant.timezone));
      await tx.invoice.updateMany({
        where: { id: existing.id, status: 'draft' },
        data: { holdedSyncState: 'awaiting_holded', issuedBy: 'holded' },
      });
    }, tenantId);
    return this.toDto(await this.findOrThrow(tenantId, existing.id));
  }

  /**
   * Enlaza la rectificativa que el tenant creó en Holded desde la factura
   * original: toma su número de Holded y la da por emitida (y compensa la
   * original si tenía importe pendiente).
   */
  async linkHoldedCreditNote(args: {
    tenantId: string;
    userId: string;
    invoiceId: string;
    holdedDocumentId: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    if (existing.status !== 'draft' || existing.holdedSyncState !== 'awaiting_holded') {
      throw new ConflictException({
        code: 'not_awaiting_holded',
        message: 'Esta factura no está pendiente de enlazar con Holded',
      });
    }
    let number: string | null;
    try {
      number = await this.holdedSync.creditNoteNumber(args.tenantId, args.holdedDocumentId);
    } catch (err) {
      throw new BadGatewayException({
        code: 'holded_request_failed',
        message: `No se pudo leer la rectificativa en Holded: ${err instanceof Error ? err.message : 'error desconocido'}`,
      });
    }
    if (!number) {
      throw new BadRequestException({
        code: 'holded_document_not_issued',
        message: 'Esa rectificativa de Holded aún no tiene número: apruébala en Holded primero',
      });
    }
    return this.issue({
      tenantId: args.tenantId,
      userId: args.userId,
      invoiceId: args.invoiceId,
      meta: args.meta,
      holdedDocument: { documentId: args.holdedDocumentId, number },
      ...(args.facilityScope !== undefined ? { facilityScope: args.facilityScope } : {}),
    });
  }

  /**
   * Emite la factura en Holded (modo 'holded'). Reserva la factura antes de
   * llamar a Holded (dos «Emitir» a la vez no crean dos facturas allí) y
   * reanuda una emisión que se quedó a medias (creada pero sin aprobar o sin
   * número). Si Holded no respondió al crearla, la factura queda reservada y
   * sale «para revisar» en Ajustes → Facturación.
   */
  private async issueInHolded(
    tenantId: string,
    existing: InvoiceWithRelations,
  ): Promise<{ documentId: string; number: string }> {
    if (existing.rectifiesInvoiceId && existing.correctionMethod === 'by_substitution') {
      throw new BadRequestException({
        code: 'holded_substitution_not_supported',
        message:
          'Con Holded como sistema de facturación, rectifica por diferencias (Holded no emite sustitutivas desde la app)',
      });
    }
    const cfg = await this.holdedSettings.resolveIssuing(tenantId);
    if ('reason' in cfg) {
      throw new BadRequestException({ code: 'holded_issuing_not_ready', message: cfg.reason });
    }
    await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, existing.id);
      const fresh = await tx.invoice.findUniqueOrThrow({
        where: { id: existing.id },
        select: {
          status: true,
          holdedSyncState: true,
          holdedDocumentId: true,
          issueDate: true,
          issueOnPayment: true,
        },
      });
      if (fresh.status !== 'draft') {
        throw new ConflictException({
          code: 'invoice_already_issued',
          message: 'La factura ya se ha emitido',
        });
      }
      if (fresh.holdedSyncState === 'creating') {
        throw new ConflictException({
          code: 'invoice_issue_in_progress',
          message:
            'Esta factura se está emitiendo en Holded o hay que comprobarla allí (Ajustes → Facturación → Holded)',
        });
      }
      if (existing.rectifiesInvoiceId) {
        await this.assertRectificationLimits(tx, {
          originalId: existing.rectifiesInvoiceId,
          selfId: existing.id,
          total: Number(existing.total),
          method: 'by_differences',
        });
      }
      if (!fresh.holdedDocumentId) {
        const tenant = await tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { timezone: true, invoiceDueDays: true },
        });
        const issueDate = this.issueDateOf(fresh, tenant.timezone);
        await this.assertIssueDateAllowed(tx, issueDate);
        await tx.invoice.update({
          where: { id: existing.id },
          data: {
            holdedSyncState: 'creating',
            holdedSyncStartedAt: new Date(),
            issueDate,
            ...(existing.dueDate || Number(existing.total) <= 0
              ? {}
              : { dueDate: this.computeDefaultDueDate(issueDate, tenant.invoiceDueDays) }),
          },
        });
      }
    }, tenantId);
    try {
      return await this.holdedSync.issueDocument(tenantId, existing.id, cfg);
    } catch (err) {
      // Holded no creó nada: la fecha de este intento no se queda en el borrador
      // (al repetirlo otro día saldría con una fecha pasada).
      await this.prisma
        .withTenant(
          (tx) =>
            tx.invoice.updateMany({
              where: {
                id: existing.id,
                status: 'draft',
                holdedDocumentId: null,
                holdedSyncState: null,
              },
              data: { issueDate: existing.issueDate, dueDate: existing.dueDate },
            }),
          tenantId,
        )
        .catch((e: unknown) =>
          this.logger.warn(`[invoices] fecha de ${existing.id} sin restaurar: ${String(e)}`),
        );
      throw new BadGatewayException({
        code: 'holded_issue_failed',
        message: `No se pudo emitir la factura en Holded: ${err instanceof Error ? err.message : 'error desconocido'}`,
      });
    }
  }

  /**
   * Emite N borradores en lote (cierre mensual). Procesa cada uno de forma
   * independiente: un fallo (ya emitida, sin serie, etc.) no tumba el resto; se
   * reporta en `failed`. Evita el cuello de botella de emitir factura a factura.
   */
  async bulkIssue(args: {
    tenantId: string;
    userId: string;
    ids: string[];
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<BulkInvoiceActionResultDto> {
    const succeeded: string[] = [];
    const failed: BulkInvoiceActionResultDto['failed'] = [];
    for (const invoiceId of args.ids) {
      try {
        await this.issue({
          tenantId: args.tenantId,
          userId: args.userId,
          invoiceId,
          meta: args.meta,
          // Quien solo ve unos locales no emite facturas de otros.
          facilityScope: args.facilityScope ?? null,
        });
        succeeded.push(invoiceId);
      } catch (err) {
        failed.push(await this.bulkFailure(args.tenantId, invoiceId, err));
      }
    }
    return { succeeded, failed };
  }

  /** Fila de error de una acción en lote: código, texto legible y número. */
  async bulkFailure(
    tenantId: string,
    invoiceId: string,
    err: unknown,
  ): Promise<BulkInvoiceActionResultDto['failed'][number]> {
    const row = await this.prisma
      .withTenant(
        (tx) =>
          tx.invoice.findFirst({
            where: { id: invoiceId },
            select: { invoiceNumber: true, sequenceNumber: true },
          }),
        tenantId,
      )
      .catch(() => null);
    return {
      id: invoiceId,
      error: this.errorCode(err),
      message: this.errorMessage(err),
      invoiceNumber: row && row.sequenceNumber > 0 ? row.invoiceNumber : null,
    };
  }

  /**
   * Envía en lote un recordatorio de pago a N facturas pendientes (issued/overdue).
   * Manual, distinto del dunning automático: el staff dispara un aviso puntual desde
   * la lista de facturas. Procesa cada una de forma independiente (un fallo —factura
   * no pendiente, sin email— no tumba el resto) y reporta en `failed`. Reutiliza la
   * plantilla `invoice_overdue_email` (trigger `invoice_overdue`).
   */
  /** Recuerda lo vencido a varios inquilinos: una por cada factura vencida. */
  async remindCustomers(args: {
    tenantId: string;
    customerIds: string[];
    facilityScope?: string[] | null;
  }): Promise<BulkInvoiceActionResultDto> {
    const rows = await this.prisma.withTenant(async (tx) => {
      const tenant = await tx.tenant.findFirst({ select: { timezone: true } });
      const today = todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
      const inScope = invoiceFacilityWhere(args.facilityScope ?? null) as Prisma.InvoiceWhereInput;
      return tx.invoice.findMany({
        where: {
          AND: [overdueInvoiceWhere(today), inScope],
          customerId: { in: args.customerIds },
        },
        select: { id: true },
      });
    }, args.tenantId);
    return this.bulkRemind({
      tenantId: args.tenantId,
      ids: rows.map((r) => r.id),
      ...(args.facilityScope ? { facilityScope: args.facilityScope } : {}),
    });
  }

  async bulkRemind(args: {
    tenantId: string;
    ids: string[];
    facilityScope?: string[] | null;
  }): Promise<BulkInvoiceActionResultDto> {
    const succeeded: string[] = [];
    const failed: BulkInvoiceActionResultDto['failed'] = [];
    // La fianza que va con una factura pendiente se recuerda con su factura.
    args = {
      ...args,
      ids: [
        ...new Set(
          await Promise.all(
            args.ids.map((id) =>
              this.prisma.withTenant((tx) => paymentHeadId(tx, args.tenantId, id), args.tenantId),
            ),
          ),
        ),
      ],
    };
    // Un solo correo por inquilino: con varias facturas suyas, uno que las lista.
    const owners = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findMany({
          where: { id: { in: args.ids } },
          select: { id: true, customerId: true },
        }),
      args.tenantId,
    );
    const byCustomer = new Map<string, string[]>();
    for (const row of owners) {
      if (!row.customerId) continue;
      byCustomer.set(row.customerId, [...(byCustomer.get(row.customerId) ?? []), row.id]);
    }
    const grouped = new Set<string>();
    for (const [customerId, ids] of byCustomer) {
      if (ids.length < 2) continue;
      for (const id of ids) grouped.add(id);
      const res = await this.sendReminderSummary(
        args.tenantId,
        customerId,
        ids,
        args.facilityScope,
      );
      succeeded.push(...res.sent);
      failed.push(...res.failed);
    }
    for (const invoiceId of args.ids) {
      if (grouped.has(invoiceId)) continue;
      try {
        await this.sendReminderForInvoice(args.tenantId, invoiceId, args.facilityScope);
        succeeded.push(invoiceId);
      } catch (err) {
        failed.push(await this.bulkFailure(args.tenantId, invoiceId, err));
      }
    }
    return { succeeded, failed };
  }

  /**
   * Varias facturas del mismo inquilino: se comprueba cada una como en el
   * recordatorio individual y las que pueden recordarse van en UN correo.
   */
  private async sendReminderSummary(
    tenantId: string,
    customerId: string,
    ids: string[],
    facilityScope?: string[] | null,
  ): Promise<{ sent: string[]; failed: BulkInvoiceActionResultDto['failed'] }> {
    const failed: BulkInvoiceActionResultDto['failed'] = [];
    const ok: { id: string; number: string; pending: number; dueDate: Date | null }[] = [];
    for (const id of ids) {
      try {
        ok.push(await this.reminderCandidate(tenantId, id, facilityScope));
      } catch (err) {
        failed.push(await this.bulkFailure(tenantId, id, err));
      }
    }
    if (ok.length === 0) return { sent: [], failed };
    if (ok.length === 1) {
      try {
        await this.sendReminderForInvoice(tenantId, ok[0]!.id, facilityScope);
        return { sent: [ok[0]!.id], failed };
      } catch (err) {
        return { sent: [], failed: [...failed, await this.bulkFailure(tenantId, ok[0]!.id, err)] };
      }
    }
    const data = await this.prisma.withTenant(async (tx) => {
      const [customer, tenant] = await Promise.all([
        tx.customer.findFirst({
          where: { id: customerId },
          select: {
            email: true,
            billingEmail: true,
            firstName: true,
            companyName: true,
            customerType: true,
            locale: true,
          },
        }),
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: {
            name: true,
            slug: true,
            customDomain: true,
            customDomainVerifiedAt: true,
            timezone: true,
          },
        }),
      ]);
      return { customer, tenant };
    }, tenantId);
    const email = data.customer?.billingEmail ?? data.customer?.email;
    if (!email) {
      for (const c of ok) {
        failed.push({
          id: c.id,
          error: 'customer_email_missing',
          message: 'El inquilino no tiene email',
          invoiceNumber: c.number,
        });
      }
      return { sent: [], failed };
    }
    const locale = emailLocale(data.customer?.locale);
    const summary = buildReminderSummary({
      tenantName: data.tenant.name,
      customerName:
        (data.customer?.customerType === 'business'
          ? data.customer.companyName
          : data.customer?.firstName) ?? '',
      locale,
      invoices: ok.map((c) => ({ number: c.number, pending: c.pending, dueDate: c.dueDate })),
      portalUrl: tenantPortalLoginUrl(
        this.config.get('WEB_BASE_URL', { infer: true }),
        data.tenant,
      ),
      today: todayInTimezone(data.tenant.timezone),
    });
    await this.communications.enqueue({
      tenantId,
      channel: 'email',
      recipient: email,
      subject: summary.subject,
      bodyText: summary.text,
      customerId,
      invoiceId: ok[0]!.id,
      variables: { invoiceIds: ok.map((c) => c.id) },
      source: 'bulk.reminder_summary',
    });
    return { sent: ok.map((c) => c.id), failed };
  }

  /** Lo que se le recordaría de una factura (o por qué no se le puede recordar). */
  private async reminderCandidate(
    tenantId: string,
    invoiceId: string,
    facilityScope?: string[] | null,
  ): Promise<{ id: string; number: string; pending: number; dueDate: Date | null }> {
    const row = await this.prisma.withTenant(async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, deletedAt: null },
        select: {
          invoiceNumber: true,
          status: true,
          total: true,
          amountPaid: true,
          dueDate: true,
          facilityId: true,
          contract: { select: { unit: { select: { facilityId: true } } } },
          productSale: { select: { facilityId: true } },
        },
      });
      if (!invoice) return null;
      if (invoice.status === 'issued' || invoice.status === 'overdue') {
        await assertNoUnappliedDebit(tx, invoiceId);
      }
      const [inFlight, plan, recent] = await Promise.all([
        hasPaymentInFlight(tx, invoiceId),
        tx.paymentPlan.findFirst({
          where: { status: 'active', invoiceIds: { has: invoiceId } },
          select: { id: true },
        }),
        tx.communication.findFirst({
          where: {
            ...remindersOfInvoice(invoiceId),
            createdAt: { gte: new Date(Date.now() - REMINDER_GAP_MS) },
          },
          select: { id: true },
        }),
      ]);
      return { invoice, inFlight, inPlan: !!plan, recent: !!recent };
    }, tenantId);
    if (!row) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    const facilityId = invoiceFacilityOf(row.invoice);
    if (facilityId) assertFacilityAllowed(facilityScope, facilityId);
    if (row.invoice.status !== 'issued' && row.invoice.status !== 'overdue') {
      throw new BadRequestException({
        code: 'invoice_not_pending',
        message: 'Solo se puede recordar una factura emitida o vencida',
      });
    }
    if (row.inFlight) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message: 'Esta factura ya tiene un cobro en curso',
      });
    }
    if (row.inPlan) {
      throw new ConflictException({
        code: 'invoice_in_payment_plan',
        message: 'Esta factura va en un plan de pagos',
      });
    }
    if (row.recent) {
      throw new ConflictException({
        code: 'reminder_recently_sent',
        message: 'Ya se le recordó esta factura en las últimas 24 horas',
      });
    }
    return {
      id: invoiceId,
      number: row.invoice.invoiceNumber,
      pending: Number(subtractAmounts(row.invoice.total, row.invoice.amountPaid)),
      dueDate: row.invoice.dueDate,
    };
  }

  /**
   * Encola un recordatorio de pago para UNA factura. Valida que esté pendiente de
   * cobro (issued/overdue), respeta el alcance por local y exige un cliente con
   * email (una F2 sin destinatario no es recordable). Lanza con un `code` claro
   * en cada caso para que `bulkRemind` lo reporte.
   */
  private async sendReminderForInvoice(
    tenantId: string,
    invoiceId: string,
    facilityScope?: string[] | null,
  ): Promise<void> {
    const data = await this.prisma.withTenant(async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, deletedAt: null },
        select: {
          invoiceNumber: true,
          status: true,
          total: true,
          amountPaid: true,
          amountRefunded: true,
          dueDate: true,
          customerId: true,
          contractId: true,
          customer: {
            select: {
              email: true,
              billingEmail: true,
              firstName: true,
              lastName: true,
              companyName: true,
              customerType: true,
              locale: true,
            },
          },
          facilityId: true,
          contract: { select: { unit: { select: { facilityId: true } } } },
          productSale: { select: { facilityId: true } },
          // La fianza que se paga con ella: el recordatorio pide las dos juntas.
          bundledReceipts: {
            where: { status: { in: ['issued', 'overdue'] }, deletedAt: null },
            select: { total: true, amountPaid: true },
          },
        },
      });
      if (!invoice) return null;
      if (invoice.status === 'issued' || invoice.status === 'overdue') {
        await assertNoUnappliedDebit(tx, invoiceId);
      }
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true, slug: true, customDomain: true, customDomainVerifiedAt: true },
      });
      const [inFlight, plan, lastReminder] = await Promise.all([
        hasPaymentInFlight(tx, invoiceId),
        tx.paymentPlan.findFirst({
          where: { status: 'active', invoiceIds: { has: invoiceId } },
          select: { id: true },
        }),
        tx.communication.findFirst({
          where: {
            ...remindersOfInvoice(invoiceId),
            createdAt: { gte: new Date(Date.now() - REMINDER_GAP_MS) },
          },
          select: { id: true },
        }),
      ]);
      const timezone =
        (await tx.tenant.findFirst({ select: { timezone: true } }))?.timezone ?? 'Europe/Madrid';
      return {
        invoice,
        tenant,
        inFlight,
        inPlan: !!plan,
        recentlyReminded: !!lastReminder,
        today: todayInTimezone(timezone),
      };
    }, tenantId);

    if (!data) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    const { invoice, tenant, inFlight, inPlan, recentlyReminded, today } = data;

    const facilityId = invoiceFacilityOf(invoice);
    if (facilityId) assertFacilityAllowed(facilityScope, facilityId);

    if (invoice.status !== 'issued' && invoice.status !== 'overdue') {
      throw new BadRequestException({
        code: 'invoice_not_pending',
        message: 'Solo se puede recordar una factura emitida o vencida',
      });
    }
    // No se pide pagar a quien ya está pagando.
    if (inFlight) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message: 'Esta factura ya tiene un cobro en curso',
      });
    }
    if (inPlan) {
      throw new ConflictException({
        code: 'invoice_in_payment_plan',
        message: 'Esta factura va en un plan de pagos',
      });
    }
    // Uno al día como mucho: dos seguidos (doble clic, o desde la lista y la
    // ficha) le llegaban dos correos iguales al inquilino.
    if (recentlyReminded) {
      throw new ConflictException({
        code: 'reminder_recently_sent',
        message: 'Ya se le recordó esta factura en las últimas 24 horas',
      });
    }
    const customer = invoice.customer;
    if (!invoice.customerId || !customer?.email) {
      throw new BadRequestException({
        code: 'customer_email_missing',
        message: 'La factura no tiene un cliente con email',
      });
    }

    const amountPending = invoice.bundledReceipts.reduce(
      (sum, r) => addAmounts(sum, subtractAmounts(r.total, r.amountPaid)),
      subtractAmounts(invoice.total, invoice.amountPaid),
    );
    const daysOverdue = invoice.dueDate
      ? Math.max(0, Math.floor((Date.now() - invoice.dueDate.getTime()) / 86_400_000))
      : 0;
    // Aún no ha vencido: otro texto («vence el…», no «venció el…»).
    const overdue = invoice.status === 'overdue' || (!!invoice.dueDate && invoice.dueDate < today);
    const locale = emailLocale(customer.locale);
    const displayName =
      customer.customerType === 'business'
        ? (customer.companyName ?? 'Empresa sin nombre')
        : [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim() || 'Sin nombre';

    await this.communications.enqueue({
      tenantId,
      channel: 'email',
      recipient: customer.billingEmail ?? customer.email,
      invoiceId,
      contractId: invoice.contractId,
      templateCode: overdue ? 'invoice_overdue_email' : 'invoice_due_reminder_email',
      trigger: 'invoice_overdue',
      // Las mismas variables que el recordatorio del escalado de impago: importes
      // y fecha legibles y el enlace para pagar (sin él, «Pagar ahora» salía vacío).
      variables: {
        customer: { firstName: customer.firstName ?? '', displayName },
        invoice: {
          number: invoice.invoiceNumber,
          total: formatEur(invoice.total, locale),
          amountPending: formatEur(amountPending, locale),
          dueDate: invoice.dueDate ? formatDateLong(invoice.dueDate, 'Europe/Madrid', locale) : '',
          daysOverdue,
        },
        portal: {
          url: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
        },
        tenant: { name: tenant.name },
      },
      customerId: invoice.customerId,
      source: 'bulk.manual_reminder',
    });
  }

  /** Texto de una excepción Nest para enseñarlo tal cual. */
  private errorMessage(err: unknown): string {
    if (err && typeof err === 'object' && 'response' in err) {
      const res = (err as { response?: unknown }).response;
      if (res && typeof res === 'object' && 'message' in res) {
        const m = (res as { message: unknown }).message;
        if (typeof m === 'string') return m;
      }
    }
    return 'No se ha podido hacer';
  }

  /** Extrae el `code` de una excepción Nest (o su mensaje) para el reporte en lote. */
  private errorCode(err: unknown): string {
    if (err && typeof err === 'object' && 'response' in err) {
      const res = (err as { response?: unknown }).response;
      if (res && typeof res === 'object' && 'code' in res) {
        return String((res as { code: unknown }).code);
      }
    }
    return err instanceof Error ? err.message : 'unknown_error';
  }

  /** Lo que se cobraría de recargo por esta factura (sin emitir nada). */
  async lateFeePreview(
    tenantId: string,
    invoiceId: string,
    facilityScope?: string[] | null,
  ): Promise<LateFeePreviewDto> {
    await this.findOrThrow(tenantId, invoiceId, facilityScope);
    const { fee, type, value } = await this.prisma.withTenant(
      (tx) => this.lateFeeFor(tx, tenantId, invoiceId),
      tenantId,
    );
    return { amount: fee, type, value };
  }

  /**
   * Comprueba que a la factura le toca recargo y calcula cuánto: emitida y ya
   * vencida, sin recargo previo, que no sea ella misma un recargo y con el
   * recargo activado en el negocio.
   */
  private async lateFeeFor(
    tx: Prisma.TransactionClient,
    tenantId: string,
    invoiceId: string,
  ): Promise<{
    customerId: string;
    contractId: string | null;
    invoiceLabel: string;
    fee: number;
    ownerId: string | null;
    type: 'percentage' | 'fixed';
    value: number;
  }> {
    const original = await tx.invoice.findFirst({
      where: { id: invoiceId, tenantId },
      select: {
        id: true,
        invoiceNumber: true,
        status: true,
        customerId: true,
        contractId: true,
        total: true,
        amountPaid: true,
        dueDate: true,
        kind: true,
        ownerId: true,
        lateFeeForInvoiceId: true,
        lateFeeInvoice: { select: { id: true } },
      },
    });
    if (!original) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    if (original.kind === 'legacy_balance') {
      throw new BadRequestException({
        code: 'invoice_not_chargeable',
        message: 'Un saldo del sistema anterior no lleva recargo por mora',
      });
    }
    if (original.kind === 'deposit_receipt') {
      throw new BadRequestException({
        code: 'invoice_not_chargeable',
        message: 'Una fianza no lleva recargo por mora',
      });
    }
    // Nunca recargo sobre recargo.
    if (original.lateFeeForInvoiceId) {
      throw new BadRequestException({
        code: 'late_fee_on_late_fee',
        message: 'Esta factura ya es un recargo por mora: no lleva otro',
      });
    }
    if (original.lateFeeInvoice) {
      throw new ConflictException({
        code: 'late_fee_already_applied',
        message: 'Esta factura ya tiene un recargo por mora',
      });
    }
    if (!original.customerId) {
      throw new BadRequestException({
        code: 'customer_required',
        message: 'La factura no tiene cliente al que recargar',
      });
    }
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { lateFeeEnabled: true, lateFeeType: true, lateFeeValue: true, timezone: true },
    });
    const today = todayInTimezone(tenant.timezone);
    const overdue =
      original.status === 'overdue' ||
      (original.status === 'issued' && !!original.dueDate && original.dueDate < today);
    if (!overdue) {
      throw new BadRequestException({
        code: 'invoice_not_overdue',
        message: 'Solo se aplica recargo a una factura ya vencida',
      });
    }
    await assertNoUnappliedDebit(tx, invoiceId);
    if (!tenant.lateFeeEnabled) {
      throw new BadRequestException({
        code: 'late_fee_disabled',
        message: 'Activa el recargo por mora en Configuración → Facturación para aplicarlo',
      });
    }
    // El porcentaje se aplica a lo que sigue pendiente, no al total: una
    // factura pagada a medias solo recarga la parte impagada.
    const base =
      Math.max(0, toCents(Number(original.total)) - toCents(Number(original.amountPaid))) / 100;
    const value = Number(tenant.lateFeeValue);
    const type = tenant.lateFeeType === 'fixed' ? 'fixed' : 'percentage';
    // Cálculo en céntimos enteros: base*% sobre floats arrastra drift al recargo.
    const fee =
      type === 'percentage'
        ? Math.round(toCents(base) * (value / 100)) / 100
        : toCents(value) / 100;
    if (fee <= 0) {
      throw new BadRequestException({
        code: 'late_fee_zero',
        message: 'El recargo configurado es 0',
      });
    }
    return {
      customerId: original.customerId,
      contractId: original.contractId,
      invoiceLabel: original.invoiceNumber ?? original.id,
      fee,
      ownerId: original.ownerId,
      type,
      value,
    };
  }

  /**
   * Recargo por mora: emite una FACTURA SEPARADA (F1, línea sin IVA — el
   * recargo es indemnizatorio) por el % del importe vencido o un € fijo,
   * según la config del tenant. Idempotente: una sola por factura original
   * (constraint único en `late_fee_for_invoice_id`).
   */
  async createLateFee(args: {
    tenantId: string;
    invoiceId: string;
    facilityScope?: string[] | null;
    userId: string | null;
  }): Promise<InvoiceDto> {
    const { tenantId, invoiceId } = args;
    // Alcance por local: asertar antes de crear el recargo.
    const overdueRow = await this.findOrThrow(tenantId, invoiceId, args.facilityScope);
    const { customerId, contractId, invoiceLabel, fee, ownerId } = await this.prisma.withTenant(
      (tx) => this.lateFeeFor(tx, tenantId, invoiceId),
      tenantId,
    );

    // Lo emite el mismo emisor que la vencida (el propietario, si lo hay).
    const series = ownerId ? null : await this.series.getDefault(tenantId);
    if (!ownerId && !series) {
      throw new BadRequestException({
        code: 'no_default_series',
        message: 'No hay serie de facturación por defecto',
      });
    }

    const created = await this.create({
      tenantId,
      userId: args.userId,
      ownerId,
      input: {
        invoiceType: 'F1',
        customerId,
        // Del contrato de la vencida: sale en su ficha y en su local (sin
        // contrato, en el local de la vencida).
        ...(contractId ? { contractId } : { facilityId: invoiceFacilityOf(overdueRow) }),
        ...(series ? { seriesId: series.id } : {}),
        items: [
          {
            description: `Recargo por mora — factura ${invoiceLabel}`,
            quantity: 1,
            unitPrice: fee,
            taxRate: 0,
          },
        ],
        verifactuMode: 'verifactu',
      },
      meta: {},
    });
    // Enlazar a la original (idempotencia real: constraint único en
    // `lateFeeForInvoiceId`). El SELECT de arriba solo evita el caso común
    // (recargo ya aplicado); dos llamadas CONCURRENTES (doble clic, o el cron
    // de dunning + un clic manual a la vez) pasan ambas ese check y cada una
    // crea su propia factura de recargo — el UPDATE que las enlaza es el
    // árbitro real: solo una lo consigue, la otra choca contra el índice único
    // y su factura recién creada queda huérfana (sin enlazar, sin emitir) →
    // se cancela en vez de dejarla suelta.
    try {
      await this.prisma.withTenant(
        (tx) =>
          tx.invoice.update({
            where: { id: created.id },
            data: { lateFeeForInvoiceId: invoiceId },
          }),
        tenantId,
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        await this.cancel({
          tenantId,
          userId: args.userId,
          invoiceId: created.id,
          ...(args.facilityScope !== undefined ? { facilityScope: args.facilityScope } : {}),
          input: { reason: 'Recargo duplicado (carrera con otra petición)' },
          meta: {},
        }).catch(() => undefined);
        throw new ConflictException({
          code: 'late_fee_already_applied',
          message: 'Esta factura ya tiene un recargo por mora',
        });
      }
      throw err;
    }
    try {
      return await this.issue({ tenantId, userId: args.userId, invoiceId: created.id, meta: {} });
    } catch (err) {
      // Sin emitir (faltan los datos fiscales, la serie…): el borrador se
      // desengancha y se anula, para que el recargo se pueda volver a aplicar
      // cuando se arregle (si no, la factura daba «ya tiene recargo» para siempre).
      await this.prisma
        .withTenant(
          (tx) =>
            tx.invoice.updateMany({
              where: { id: created.id, status: 'draft' },
              data: { lateFeeForInvoiceId: null, status: 'cancelled', cancelledAt: new Date() },
            }),
          tenantId,
        )
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Vuelve a enviar a la AEAT el último registro de una factura:
   *   - si no llegó o no se sabe (`pending`/`error`), el mismo registro;
   *   - si la AEAT lo rechazó o lo aceptó con avisos, un registro nuevo de
   *     subsanación con los datos corregidos (el original no se toca): alta
   *     con Subsanacion=S —RechazoPrevio=X si la AEAT no tiene la factura, S
   *     si la tiene— o, si era una anulación, otra anulación.
   * Una aceptada no se reenvía (sería un alta duplicada).
   */
  async resendAeat(
    invoiceId: string,
    tenantId: string,
    facilityScope?: string[] | null,
    opts: { userId?: string | null; reason?: string | null } = {},
  ): Promise<{ queued: true; invoiceId: string; subsanacion: boolean }> {
    const existing = await this.findOrThrow(tenantId, invoiceId, facilityScope);
    if (existing.status === 'draft' || (existing.status === 'cancelled' && !existing.voidedAt)) {
      throw new BadRequestException({
        code: 'invoice_draft_not_sendable',
        message: 'No se puede reenviar a AEAT una factura en borrador',
      });
    }
    // Un justificante de fianza no es una factura: no va a la AEAT.
    if (existing.kind === 'legacy_balance') {
      throw new BadRequestException({
        code: 'not_an_invoice',
        message: 'Un saldo del sistema anterior no es una factura nuestra: no va a la AEAT',
      });
    }
    if (existing.kind === 'deposit_receipt') {
      throw new BadRequestException({
        code: 'not_an_invoice',
        message: 'Un justificante de fianza no se envía a la AEAT',
      });
    }
    if (existing.issuedBy === 'holded') {
      throw new BadRequestException({
        code: 'issued_by_holded',
        message: 'Esta factura la emitió Holded: su registro en Veri*Factu se gestiona allí',
      });
    }
    this.assertVerifactuRecord(existing);
    const ownerId = existing.ownerId ?? null;
    const reason = opts.reason?.trim() || null;
    let recipientChanged = false;
    const subsanacion = await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, invoiceId);
      const latest = await this.verifactuRecords.latest(tx, invoiceId);
      if (!latest) {
        throw new BadRequestException({
          code: 'not_a_verifactu_record',
          message: 'Esta factura no tiene registro de Veri*Factu',
        });
      }
      // Ya registrada en la AEAT: reenviarla sería un alta duplicada.
      if (latest.status === 'accepted') {
        throw new BadRequestException({
          code: 'already_accepted',
          message:
            latest.kind === 'anulacion'
              ? 'La AEAT ya registró la anulación de esta factura'
              : 'La AEAT ya aceptó esta factura: no se reenvía',
        });
      }
      if (latest.status === 'pending' || latest.status === 'error') {
        // Se conserva `sentAt` (el último intento). Si un envío anterior llegó,
        // la AEAT contesta «duplicado» con lo que tiene.
        await tx.verifactuRecord.update({
          where: { id: latest.id },
          data: { status: 'pending', csv: null, response: Prisma.JsonNull },
        });
        await this.verifactuRecords.syncInvoices(tx, [invoiceId]);
        return false;
      }
      if (existing.status === 'rectified') {
        throw new BadRequestException({
          code: 'invoice_rectified',
          message:
            'Esta factura ya se rectificó: vale su rectificativa, que lleva su propio registro',
        });
      }
      // ¿La tiene la AEAT? (alguna de sus altas se registró)
      const registered =
        (await tx.verifactuRecord.count({
          where: {
            invoiceId,
            kind: 'alta',
            status: { in: ['accepted', 'accepted_with_warnings'] },
          },
        })) > 0;
      if (latest.kind === 'anulacion') {
        // Anulación rechazada: otra, por rechazo (la AEAT tiene la factura) o
        // sin registro previo (no la tiene).
        await this.verifactuRecords.createAnulacion(tx, {
          tenantId,
          invoiceId,
          ownerId,
          sinRegistroPrevio: !registered,
          rechazoPrevio: registered,
          reason,
          userId: opts.userId ?? null,
        });
      } else {
        // El cliente ya corregido va en el registro y queda en la factura. En
        // una simplificada el registro no lleva cliente: no hay nada que cambiar.
        let recipient: InvoiceRecipientData | null = null;
        if (!isSimplifiedInvoice(existing.invoiceType)) {
          ({ recipient, changed: recipientChanged } = await refreezeRecipient(tx, invoiceId));
          // Sin identificar al cliente, la AEAT lo rechazaría otra vez.
          if (this.verifactu.realMode) {
            this.assertPartyIdentifiable(existing.invoiceType, recipient);
          }
        }
        await this.verifactuRecords.createAlta(tx, {
          tenantId,
          invoiceId,
          ownerId,
          recipient,
          subsanacion: true,
          // Aceptada con avisos: subsanación sin rechazo previo.
          rechazoPrevio: latest.status === 'rejected' ? (registered ? 'S' : 'X') : null,
          reason,
          userId: opts.userId ?? null,
        });
      }
      await this.verifactuRecords.syncInvoices(tx, [invoiceId]);
      return true;
    }, tenantId);
    // Sin esperar al reintento de un envío fallido; la espera que pidió la AEAT
    // entre un envío y otro sí se respeta.
    await this.verifactuDispatcher.schedule(tenantId, ownerId, { retryNow: true });
    if (subsanacion) {
      await this.audit.write({
        tenantId,
        userId: opts.userId ?? null,
        action: 'invoice.verifactu_corrected',
        entityType: 'Invoice',
        entityId: invoiceId,
        changes: { reason, ...(recipientChanged ? { recipientUpdated: true } : {}) },
        ipAddress: null,
        userAgent: null,
      });
    }
    if (recipientChanged) {
      // El PDF guardado lleva los datos anteriores del cliente.
      this.events.emit(INVOICE_PDF_REQUESTED, {
        tenantId,
        invoiceId,
        refresh: true,
      } satisfies InvoicePdfRequestedPayload);
    }
    this.logger.log(
      `[verifactu] ${subsanacion ? 'subsanación' : 'reenvío'} encolado para invoice ${invoiceId} (tenant ${tenantId})`,
    );
    return { queued: true, invoiceId, subsanacion };
  }

  /** Los registros de Veri*Factu de una factura, en el orden de la cadena. */
  async listVerifactuRecords(
    invoiceId: string,
    tenantId: string,
    facilityScope?: string[] | null,
  ): Promise<VerifactuRecordDto[]> {
    await this.findOrThrow(tenantId, invoiceId, facilityScope);
    return this.prisma.withTenant(
      (tx) => this.verifactuRecords.listForInvoice(tx, invoiceId),
      tenantId,
    );
  }

  /** Emitida sin Veri*Factu (el negocio no lo tenía activado): no hay registro que enviar. */
  private assertVerifactuRecord(invoice: { hash: string | null }): void {
    if (!invoice.hash) {
      throw new BadRequestException({
        code: 'not_a_verifactu_record',
        message:
          'Esta factura se emitió sin Veri*Factu (no estaba activado): no se envía a la AEAT',
      });
    }
  }

  /**
   * Consulta a AEAT el estado actual de la factura (sub-bloque 15A.1).
   * Llama a `VerifactuService.refreshStatus` y devuelve el DTO actualizado
   * para que la UI pueda refrescar el badge inmediatamente. Usado por el
   * boton "Consultar AEAT" del badge cuando la factura quedo `pending`
   * o `error`.
   */
  async refreshAeatStatus(
    invoiceId: string,
    tenantId: string,
    facilityScope?: string[] | null,
  ): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(tenantId, invoiceId, facilityScope);
    if (existing.kind === 'legacy_balance') {
      throw new BadRequestException({
        code: 'not_an_invoice',
        message: 'Un saldo del sistema anterior no es una factura nuestra: no va a la AEAT',
      });
    }
    if (existing.kind === 'deposit_receipt') {
      throw new BadRequestException({
        code: 'not_an_invoice',
        message: 'Un justificante de fianza no se envía a la AEAT',
      });
    }
    if (existing.status === 'draft') {
      throw new BadRequestException({
        code: 'invoice_draft_not_sendable',
        message: 'No se puede consultar a AEAT una factura en borrador',
      });
    }
    this.assertVerifactuRecord(existing);
    await this.verifactu.refreshStatus(invoiceId, tenantId);
    return this.toDto(await this.findOrThrow(tenantId, invoiceId));
  }

  /**
   * Anula una factura.
   * - Borrador → `cancelled` (no tiene número ni efecto fiscal).
   * - Emitida (issued/overdue) y sin cobros → `rectified` + rectificativa de
   *   abono por el total, emitida en el acto (R4; R5 si la original es una
   *   simplificada). La original sigue en los informes fiscales y la
   *   rectificativa resta; Holded recibe la rectificativa.
   * Con cobros hay que reembolsar o rectificar a mano (400 `invoice_has_payments`).
   */
  async cancel(args: {
    tenantId: string;
    /** `null` cuando lo lanza un proceso automático (cron de bookings impagados). */
    userId: string | null;
    invoiceId: string;
    facilityScope?: string[] | null;
    input: CancelInvoiceInput;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    if (existing.kind === 'deposit_receipt') {
      return this.cancelDepositReceipt(args);
    }
    if (existing.kind === 'legacy_balance') {
      return this.cancelLegacyBalance(args);
    }
    if (existing.status !== 'draft') {
      return this.cancelIssued(args);
    }
    this.assertTransition(existing.status as InvoiceStatusValue, 'cancelled');
    const { count } = await this.prisma.withTenant(async (tx) => {
      // El borrador de un primer pago puede tener el cobro en marcha (adeudo
      // SEPA, tarjeta sin respuesta): anularlo dejaría ese cobro sin factura.
      if (existing.issueOnPayment) {
        await lockInvoiceRow(tx, args.invoiceId);
        const paid = await tx.invoice.findUniqueOrThrow({
          where: { id: args.invoiceId },
          select: { amountPaid: true },
        });
        if (isGreaterThan(paid.amountPaid, 0)) {
          throw new BadRequestException({
            code: 'invoice_has_payments',
            message: 'Ya está cobrada y falta emitirla: emítela y, si procede, devuelve el cobro',
          });
        }
        if (await hasIncomingPayment(tx, args.invoiceId)) {
          throw new ConflictException({
            code: 'payment_in_progress',
            message: 'Hay un cobro en curso para esta factura: espera a que se resuelva',
          });
        }
      }
      return tx.invoice.updateMany({
        where: { id: args.invoiceId, status: 'draft' },
        data: { status: 'cancelled', cancelledAt: new Date() },
      });
    }, args.tenantId);
    if (count === 0) {
      // Se emitió entre la lectura y la anulación: se anula como emitida.
      return this.cancelIssued(args);
    }
    // El mes gratis, la señal o la recompensa que gastaba vuelven al contrato.
    await this.releaseConsumedBenefits(args.tenantId, args.invoiceId);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findUniqueOrThrow({
          where: { id: args.invoiceId },
          include: this.includeRelations(),
        }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.cancelled',
      entityType: 'Invoice',
      entityId: updated.id,
      changes: { reason: args.input.reason ?? null },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    this.events.emit(DOMAIN_EVENTS.invoice_cancelled, {
      tenantId: args.tenantId,
      invoiceId: updated.id,
    } satisfies InvoiceCancelledPayload);
    return this.toDto(updated);
  }

  /**
   * Justificante de fianza (no es una factura): se anula sin rectificativa si
   * no tiene cobros, también el que aún espera al pago de su reserva. Si ya se
   * cobró, se devuelve con la liquidación de la fianza del contrato.
   */
  private async cancelDepositReceipt(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    input: CancelInvoiceInput;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const updated = await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, args.invoiceId);
      const fresh = await tx.invoice.findUniqueOrThrow({ where: { id: args.invoiceId } });
      if (fresh.status !== 'issued' && fresh.status !== 'overdue' && fresh.status !== 'draft') {
        throw new BadRequestException({
          code: 'invoice_not_cancellable',
          message: 'El justificante ya está cobrado o anulado',
        });
      }
      if (isGreaterThan(fresh.amountPaid, 0)) {
        throw new BadRequestException({
          code: 'invoice_has_payments',
          message: 'La fianza ya se cobró: devuélvela al liquidar la fianza del contrato',
        });
      }
      const inFlight = await tx.payment.count({
        where: { invoiceId: args.invoiceId, status: { in: ['pending', 'processing'] } },
      });
      if (inFlight > 0) {
        throw new ConflictException({
          code: 'payment_in_progress',
          message: 'Hay un cobro en curso para esta fianza: espera a que se resuelva',
        });
      }
      await assertNotInSepaRemittance(tx, args.invoiceId);
      const receipt = await tx.invoice.update({
        where: { id: args.invoiceId },
        data: { status: 'cancelled', cancelledAt: new Date() },
        include: this.includeRelations(),
      });
      // El inquilino no la va a pagar: el contrato se queda sin fianza (si no,
      // seguiría «pendiente de cobro» y con el botón de cobrarla en el local).
      let waived: number | null = null;
      if (args.input.waiveDeposit && fresh.contractId) {
        const contract = await tx.contract.findFirst({
          where: {
            id: fresh.contractId,
            deletedAt: null,
            status: { in: ['draft', 'active', 'ending'] },
          },
          select: { depositAmount: true },
        });
        if (contract && isGreaterThan(contract.depositAmount, 0)) {
          // Otro justificante de esta fianza ya cobrado: se devuelve liquidándola.
          const collected = await tx.invoice.count({
            where: {
              contractId: fresh.contractId,
              kind: 'deposit_receipt',
              deletedAt: null,
              amountPaid: { gt: 0 },
            },
          });
          if (collected === 0) {
            waived = Number(contract.depositAmount);
            await tx.contract.update({
              where: { id: fresh.contractId },
              data: { depositAmount: 0, depositStatus: 'none' },
            });
            await tx.contractEvent.create({
              data: {
                tenantId: args.tenantId,
                contractId: fresh.contractId,
                eventType: 'note_added',
                payload: {
                  event: 'deposit_waived',
                  amount: waived,
                  receiptNumber: fresh.invoiceNumber,
                  reason: args.input.reason ?? null,
                } as Prisma.InputJsonValue,
                createdByUserId: args.userId,
              },
            });
          }
        }
      }
      return { ...receipt, waived };
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.deposit_receipt_cancelled',
      entityType: 'Invoice',
      entityId: updated.id,
      changes: { reason: args.input.reason ?? null, depositWaived: updated.waived },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /**
   * Justificante de fianza de un contrato: documento aparte de la factura (la
   * fianza es una garantía, no una venta: sin IVA, sin Veri*Factu y fuera de
   * los informes fiscales, de Holded y de los ingresos). Número `FZ-<contrato>`
   * fuera de la numeración fiscal. `bundledWithInvoiceId`: la factura con la
   * que se cobra en un solo pago.
   *
   * Uno vivo por contrato: si ya lo tiene (otra petición a la vez, un doble
   * clic), devuelve ese en vez de crear otro.
   */
  async createDepositReceipt(args: DepositReceiptArgs): Promise<InvoiceDto> {
    const series = await this.series.getDefault(args.tenantId);
    if (!series) {
      throw new BadRequestException({
        code: 'invoice_series_required',
        message: 'Crea una serie de facturación antes de cobrar fianzas',
      });
    }
    const { receipt, existed } = await this.prisma.withTenant(
      (tx) => this.insertDepositReceipt(tx, { ...args, seriesId: series.id }),
      args.tenantId,
    );
    if (!existed) await this.depositReceiptCreated(args, receipt.id);
    return this.toDto(receipt);
  }

  /**
   * El justificante de fianza dentro de la transacción de quien llama (con la
   * primera factura: o quedan los dos o ninguno), o el que ya tuviera el
   * contrato. Al confirmarla, si es nuevo, hay que llamar a `depositReceiptCreated`.
   */
  async insertDepositReceipt(
    tx: Prisma.TransactionClient,
    args: DepositReceiptArgs & { seriesId: string },
  ): Promise<{ receipt: InvoiceWithRelations; existed: boolean }> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text), hashtext(${`deposit-receipt:${args.contractId}`}::text))`;
    const live = await tx.invoice.findFirst({
      where: {
        contractId: args.contractId,
        kind: 'deposit_receipt',
        deletedAt: null,
        status: { not: 'cancelled' },
      },
      include: this.includeRelations(),
      orderBy: { createdAt: 'desc' },
    });
    if (live) return { receipt: live, existed: true };
    const base = `FZ-${args.contractNumber}`;
    const taken = await tx.invoice.count({
      where: { invoiceNumber: { startsWith: base } },
    });
    const ownerOfContract = await tx.contract.findFirst({
      where: { id: args.contractId },
      select: { ownerId: true },
    });
    const receipt = await tx.invoice.create({
      data: {
        tenantId: args.tenantId,
        customerId: args.customerId,
        contractId: args.contractId,
        // Del propietario del contrato (para su liquidación), aunque no sea fiscal.
        ...(ownerOfContract?.ownerId ? { ownerId: ownerOfContract.ownerId } : {}),
        seriesId: args.seriesId,
        sequenceNumber: 0,
        invoiceNumber: taken === 0 ? base : `${base}-${taken + 1}`,
        kind: 'deposit_receipt',
        ...(args.awaitingPayment
          ? { status: 'draft' as const, issueOnPayment: true }
          : {
              status: 'issued' as const,
              // El día del negocio, no el de UTC.
              issueDate: await this.tenantDay(tx),
              ...(await frozenParties(tx, {
                tenantId: args.tenantId,
                ownerId: ownerOfContract?.ownerId ?? null,
                customerId: args.customerId,
              })),
            }),
        invoiceType: 'F1',
        ...(args.dueDate ? { dueDate: args.dueDate } : {}),
        bundledWithInvoiceId: args.bundledWithInvoiceId,
        subtotal: args.amount,
        taxAmount: 0,
        total: args.amount,
        notes:
          'Justificante de fianza: garantía reembolsable al terminar el contrato. No es una factura.',
        items: {
          create: [
            {
              tenantId: args.tenantId,
              description: `Fianza del contrato ${args.contractNumber}`,
              quantity: 1,
              unitPrice: args.amount,
              taxRate: 0,
              taxAmount: 0,
              total: args.amount,
              relatedContractId: args.contractId,
              position: 0,
            },
          ],
        },
      },
      include: this.includeRelations(),
    });
    return { receipt, existed: false };
  }

  /** Registro de actividad y PDF de un justificante de fianza recién creado. */
  async depositReceiptCreated(args: DepositReceiptArgs, invoiceId: string): Promise<void> {
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.deposit_receipt_created',
      entityType: 'Invoice',
      entityId: invoiceId,
      changes: { contractId: args.contractId, amount: args.amount },
      ipAddress: null,
      userAgent: null,
    });
    // El PDF, cuando es cobrable (el que espera al pago, al entrar el cobro).
    if (!args.awaitingPayment) {
      this.events.emit(INVOICE_PDF_REQUESTED, {
        tenantId: args.tenantId,
        invoiceId,
      } satisfies InvoicePdfRequestedPayload);
    }
  }

  /**
   * Saldo pendiente de una factura del sistema anterior (migración desde otro
   * programa). Es deuda del inquilino y se cobra como una factura (Deudores,
   * remesas, caja, portal…), pero no es una factura nuestra: número interno
   * `SA-<número original>` fuera de la numeración fiscal, sin IVA desglosado,
   * sin Veri*Factu y sin el aviso de «factura emitida». Nace con los
   * recordatorios y cobros automáticos pausados (`dunningPaused`) salvo que se
   * pida lo contrario.
   */
  async createLegacyBalance(args: {
    tenantId: string;
    userId: string | null;
    customerId: string;
    contractId: string | null;
    /** Local al que se imputa (el del contrato; sin contrato, el que se indique). */
    facilityId: string | null;
    legacyNumber: string | null;
    legacyIssueDate: Date | null;
    dueDate: Date;
    concept: string;
    /** Lo que falta por pagar, con IVA (> 0). */
    amount: number;
    source: string;
    importId: string | null;
    dunningPaused?: boolean;
  }): Promise<InvoiceDto> {
    if (!(args.amount > 0)) {
      throw new BadRequestException({
        code: 'invalid_amount',
        message: 'El importe pendiente tiene que ser mayor que 0',
      });
    }
    const series = await this.series.getDefault(args.tenantId);
    if (!series) {
      throw new BadRequestException({
        code: 'invoice_series_required',
        message: 'Crea una serie de facturación antes de importar saldos',
      });
    }
    const created = await this.prisma.withTenant(async (tx) => {
      const tenant = await tx.tenant.findFirst({ select: { timezone: true } });
      const today = todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
      const contract = args.contractId
        ? await tx.contract.findFirst({
            where: { id: args.contractId, customerId: args.customerId },
            select: { ownerId: true, unit: { select: { facilityId: true } } },
          })
        : null;
      if (args.contractId && !contract) {
        throw new BadRequestException({
          code: 'contract_not_found',
          message: 'El contrato no es de este inquilino',
        });
      }
      const base = legacyBalanceNumber(args.legacyNumber, new Set());
      const taken = await tx.invoice.findMany({
        where: { invoiceNumber: { startsWith: base } },
        select: { invoiceNumber: true },
      });
      const invoiceNumber = legacyBalanceNumber(
        args.legacyNumber,
        new Set(taken.map((t) => t.invoiceNumber)),
      );
      const amount = toCents(args.amount) / 100;
      const parties = await frozenParties(tx, {
        tenantId: args.tenantId,
        ownerId: contract?.ownerId ?? null,
        customerId: args.customerId,
      });
      return tx.invoice.create({
        data: {
          tenantId: args.tenantId,
          customerId: args.customerId,
          contractId: args.contractId,
          ...(contract?.unit?.facilityId
            ? {}
            : args.facilityId
              ? { facilityId: args.facilityId }
              : {}),
          // Del propietario del contrato (su liquidación lo cuenta al cobrarse).
          ...(contract?.ownerId ? { ownerId: contract.ownerId } : {}),
          seriesId: series.id,
          sequenceNumber: 0,
          invoiceNumber,
          kind: 'legacy_balance',
          ...parties,
          status: args.dueDate < today ? 'overdue' : 'issued',
          invoiceType: 'F1',
          issueDate: args.legacyIssueDate ?? today,
          dueDate: args.dueDate,
          subtotal: amount,
          taxAmount: 0,
          total: amount,
          legacyNumber: args.legacyNumber,
          legacyIssueDate: args.legacyIssueDate,
          legacySource: args.source,
          legacyImportId: args.importId,
          dunningPaused: args.dunningPaused ?? true,
          notes: 'Saldo pendiente de una factura del sistema anterior. No es una factura.',
          items: {
            create: [
              {
                tenantId: args.tenantId,
                description: args.concept,
                quantity: 1,
                unitPrice: amount,
                taxRate: 0,
                // No es una operación nuestra: fuera del IVA (no se declara aquí).
                taxCategory: 'N1',
                taxAmount: 0,
                total: amount,
                ...(args.contractId ? { relatedContractId: args.contractId } : {}),
                position: 0,
              },
            ],
          },
        },
        include: this.includeRelations(),
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.legacy_balance_created',
      entityType: 'Invoice',
      entityId: created.id,
      changes: {
        legacyNumber: args.legacyNumber,
        amount: toCents(args.amount) / 100,
        importId: args.importId,
      },
      ipAddress: null,
      userAgent: null,
    });
    // El PDF («Recibo pendiente… Esto no es una factura»), para el portal y el correo.
    this.events.emit(INVOICE_PDF_REQUESTED, {
      tenantId: args.tenantId,
      invoiceId: created.id,
    } satisfies InvoicePdfRequestedPayload);
    return this.toDto(created);
  }

  /**
   * «Anular saldo»: un saldo del sistema anterior que ya no se debe (se pagó
   * allí, se perdonó, era un error). Sin rectificativa: no es una factura. Sin
   * cobros queda anulado; con cobros, lo cobrado se queda y el resto se salda
   * con una compensación (no es dinero cobrado). Los importes y las líneas del
   * saldo no se tocan. Siempre con motivo.
   */
  private async cancelLegacyBalance(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    input: CancelInvoiceInput;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const reason = args.input.reason?.trim();
    if (!reason) {
      throw new BadRequestException({
        code: 'reason_required',
        message: 'Indica por qué se anula el saldo',
      });
    }
    const updated = await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, args.invoiceId);
      const fresh = await tx.invoice.findUniqueOrThrow({ where: { id: args.invoiceId } });
      if (fresh.status !== 'issued' && fresh.status !== 'overdue') {
        throw new BadRequestException({
          code: 'invoice_not_cancellable',
          message: 'El saldo ya está cobrado o anulado',
        });
      }
      if (await hasIncomingPayment(tx, args.invoiceId)) {
        throw new ConflictException({
          code: 'payment_in_progress',
          message: 'Hay un cobro en curso para este saldo: espera a que se resuelva',
        });
      }
      await assertNotInSepaRemittance(tx, args.invoiceId);
      // Los pasos del escalado que quedaban dejan de tener sentido.
      await tx.dunningAction.updateMany({
        where: { invoiceId: args.invoiceId, status: 'scheduled' },
        data: { status: 'cancelled' },
      });
      // La factura del histórico de la que salía deja de estar enlazada: el lote
      // del histórico se puede deshacer y, si sigue pendiente, volver a crearlo.
      await tx.legacyInvoice.updateMany({
        where: { balanceInvoiceId: args.invoiceId },
        data: { balanceInvoiceId: null },
      });
      const paid = Number(fresh.amountPaid);
      const now = new Date();
      const writtenOffCents = toCents(fresh.total) - toCents(fresh.amountPaid);
      if (paid > 0 && writtenOffCents > 0) {
        await tx.payment.create({
          data: {
            tenantId: args.tenantId,
            invoiceId: args.invoiceId,
            customerId: fresh.customerId,
            amount: writtenOffCents / 100,
            methodType: 'credit_note',
            gateway: 'manual',
            status: 'succeeded',
            paidAt: now,
            notes: `Saldo anulado: ${reason}`,
          },
        });
      }
      return tx.invoice.update({
        where: { id: args.invoiceId },
        data:
          paid > 0
            ? {
                // Lo cobrado se queda; lo demás ya no se debe.
                amountPaid: fresh.total,
                status: 'paid',
                paidAt: fresh.paidAt ?? now,
                voidedAt: now,
                voidReason: reason,
                voidedByUserId: args.userId,
              }
            : {
                status: 'cancelled',
                cancelledAt: now,
                voidedAt: now,
                voidReason: reason,
                voidedByUserId: args.userId,
              },
        include: this.includeRelations(),
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.legacy_balance_cancelled',
      entityType: 'Invoice',
      entityId: updated.id,
      changes: { reason, writtenOff: updated.status === 'paid' },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    // Quien tenía el acceso cortado o un expediente solo por esta deuda, lo recupera.
    this.events.emit(DOMAIN_EVENTS.invoice_voided, {
      tenantId: args.tenantId,
      invoiceId: updated.id,
    } satisfies InvoiceVoidedPayload);
    return this.toDto(updated);
  }

  /**
   * Activa o pausa los recordatorios de impago y los cobros automáticos de
   * saldos anteriores. Al activarlos, el escalado los programa desde hoy (no
   * desde el vencimiento original: no salta todo de golpe). Al pausarlos se
   * cancelan los pasos que quedaban. `importId` = todos los del lote.
   */
  async setLegacyReminders(args: {
    tenantId: string;
    userId: string | null;
    enabled: boolean;
    invoiceId?: string;
    importId?: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<{ updated: number }> {
    if (args.invoiceId) {
      const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
      if (existing.kind !== 'legacy_balance') {
        throw new BadRequestException({
          code: 'not_a_legacy_balance',
          message: 'Solo los saldos del sistema anterior tienen los recordatorios pausados',
        });
      }
    }
    const ids = await this.prisma.withTenant(async (tx) => {
      const rows = await tx.invoice.findMany({
        where: {
          kind: 'legacy_balance',
          deletedAt: null,
          status: { in: ['issued', 'overdue'] },
          // Los que hay que cambiar: pausados para activarlos, activos para pausarlos.
          dunningPaused: args.enabled,
          ...(args.invoiceId ? { id: args.invoiceId } : {}),
          ...(args.importId ? { legacyImportId: args.importId } : {}),
          ...(args.facilityScope
            ? { AND: [invoiceFacilityWhere(args.facilityScope) as Prisma.InvoiceWhereInput] }
            : {}),
        },
        select: { id: true },
      });
      const list = rows.map((r) => r.id);
      if (list.length === 0) return list;
      await tx.invoice.updateMany({
        where: { id: { in: list } },
        // Su recibo en PDF dice cómo se cobra: se vuelve a generar al pedirlo.
        data: { dunningPaused: !args.enabled, pdfUrl: null },
      });
      if (!args.enabled) {
        await tx.dunningAction.updateMany({
          where: { invoiceId: { in: list }, status: 'scheduled' },
          data: { status: 'cancelled' },
        });
      }
      return list;
    }, args.tenantId);
    if (ids.length > 0) {
      await this.audit.write({
        tenantId: args.tenantId,
        userId: args.userId,
        action: args.enabled
          ? 'invoice.legacy_reminders_enabled'
          : 'invoice.legacy_reminders_paused',
        entityType: 'Invoice',
        entityId: args.invoiceId ?? ids[0]!,
        changes: { count: ids.length, importId: args.importId ?? null },
        ipAddress: args.meta.ipAddress ?? null,
        userAgent: args.meta.userAgent ?? null,
      });
      if (args.enabled) {
        this.events.emit(DOMAIN_EVENTS.invoice_reminders_enabled, {
          tenantId: args.tenantId,
          invoiceIds: ids,
        } satisfies InvoiceRemindersEnabledPayload);
      }
    }
    return { updated: ids.length };
  }

  /**
   * Justificantes de fianza que esperaban al pago de su reserva: pasan a
   * cobrables (con su fecha y su PDF) al entrar el cobro o emitirse la factura
   * con la que van. Sin vencimiento propio, toman el de esa factura.
   */
  private async releasePendingReceipts(
    tenantId: string,
    where: Prisma.InvoiceWhereInput,
  ): Promise<void> {
    const released = await this.prisma.withTenant(async (tx) => {
      const pending = await tx.invoice.findMany({
        where: {
          ...where,
          kind: 'deposit_receipt',
          status: 'draft',
          issueOnPayment: true,
          deletedAt: null,
        },
        select: {
          id: true,
          ownerId: true,
          customerId: true,
          dueDate: true,
          bundledWithInvoice: { select: { dueDate: true } },
        },
      });
      const out: string[] = [];
      const today = await this.tenantDay(tx);
      for (const r of pending) {
        const parties = await frozenParties(tx, {
          tenantId,
          ownerId: r.ownerId,
          customerId: r.customerId,
        });
        const moved = await tx.invoice.updateMany({
          where: { id: r.id, status: 'draft' },
          data: {
            status: 'issued',
            issueDate: today,
            dueDate: r.dueDate ?? r.bundledWithInvoice?.dueDate ?? null,
            ...parties,
          },
        });
        if (moved.count === 1) out.push(r.id);
      }
      return out;
    }, tenantId);
    for (const invoiceId of released) {
      this.events.emit(INVOICE_PDF_REQUESTED, {
        tenantId,
        invoiceId,
      } satisfies InvoicePdfRequestedPayload);
    }
  }

  /** Anula una factura emitida con una rectificativa de abono por el total. */
  private async cancelIssued(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    input: CancelInvoiceInput;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const reason = args.input.reason?.trim() || 'Anulación de la factura';
    // La rectificativa también lleva los datos fiscales del emisor: se comprueba
    // antes de tocar nada (si no, la original quedaba anulada sin su abono).
    await this.prisma.withTenant(async (tx) => {
      const row = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        select: { ownerId: true, issuedBy: true },
      });
      if (row.issuedBy === 'holded') return;
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: args.tenantId },
        select: {
          taxId: true,
          billingLegalName: true,
          billingAddress: true,
          billingPostalCode: true,
          billingCity: true,
        },
      });
      await this.assertIssuerFiscalData(tx, row.ownerId, tenant);
    }, args.tenantId);
    // Reserva atómica: la factura pasa a `rectified` con la fila bloqueada y
    // comprobando que sigue sin cobros ni cobros en curso. Dos anulaciones a
    // la vez no emiten dos rectificativas.
    const original = await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, args.invoiceId);
      const fresh = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        include: { items: { orderBy: { position: 'asc' } } },
      });
      if (fresh.status !== 'issued' && fresh.status !== 'overdue') {
        throw new BadRequestException({
          code: 'invoice_not_cancellable',
          message:
            fresh.status === 'rectified' || fresh.status === 'cancelled'
              ? 'La factura ya está anulada'
              : 'Una factura cobrada no se anula: reembólsala o emite una rectificativa',
        });
      }
      if (fresh.invoiceType !== 'F1' && fresh.invoiceType !== 'F2') {
        throw new BadRequestException({
          code: 'invoice_not_cancellable',
          message: 'Una rectificativa no se anula: emite otra rectificativa',
        });
      }
      // La retención de IRPF no es un cobro: no impide anular.
      if (isGreaterThan(subtractAmounts(fresh.amountPaid, fresh.withholdingAmount), 0)) {
        throw new BadRequestException({
          code: 'invoice_has_payments',
          message:
            'La factura tiene cobros: reembolsa lo cobrado o emite una rectificativa por la diferencia',
        });
      }
      const inFlight = await tx.payment.count({
        where: { invoiceId: args.invoiceId, status: { in: ['pending', 'processing'] } },
      });
      if (inFlight > 0) {
        throw new ConflictException({
          code: 'payment_in_progress',
          message: 'Hay un cobro en curso para esta factura: espera a que se resuelva',
        });
      }
      await assertNotInSepaRemittance(tx, args.invoiceId);
      await tx.invoice.update({
        where: { id: args.invoiceId },
        data: { status: 'rectified', cancelledAt: new Date() },
      });
      return fresh;
    }, args.tenantId);

    // Líneas en negativo con los importes EXACTOS de la original: volver a
    // calcularlos con el precio (que se guarda con dos decimales) podía dejar
    // céntimos sin compensar. La cantidad y el precio se conservan si dan esa
    // misma base; si no (cantidad con decimales), una unidad por la base.
    const items = original.items.map((it): RectifyLine => {
      const taxCents = toCents(it.taxAmount);
      const totalCents = toCents(it.total);
      const baseCents = totalCents - taxCents;
      const qty = Number(it.quantity);
      const same = Number.isInteger(qty) && qty > 0 && toCents(it.unitPrice) * qty === baseCents;
      return {
        description: it.description,
        quantity: same ? qty : 1,
        unitPrice: -(same ? toCents(it.unitPrice) : baseCents) / 100,
        exact: { taxCents: -taxCents, totalCents: -totalCents },
        taxRate: Number(it.taxRate),
        taxCategory: it.taxCategory as InvoiceTaxCategory,
        ...(it.relatedContractId ? { relatedContractId: it.relatedContractId } : {}),
        ...(it.relatedUnitId ? { relatedUnitId: it.relatedUnitId } : {}),
        ...(it.periodStart ? { periodStart: it.periodStart.toISOString().slice(0, 10) } : {}),
        ...(it.periodEnd ? { periodEnd: it.periodEnd.toISOString().slice(0, 10) } : {}),
      };
    });

    let rectificationId: string;
    try {
      const draft = await this.rectify({
        originalInvoiceId: original.id,
        tenantId: args.tenantId,
        userId: args.userId,
        input: {
          rectificationType: original.invoiceType === 'F2' ? 'R5' : 'R4',
          reason,
          correctionMethod: 'by_differences',
          items,
        },
        meta: args.meta,
        allowRectifiedOriginal: true,
      });
      rectificationId = draft.id;
    } catch (err) {
      // Sin rectificativa no hay anulación: la factura vuelve a su estado.
      await this.prisma.withTenant(
        (tx) =>
          tx.invoice.updateMany({
            where: { id: original.id, status: 'rectified' },
            data: { status: original.status, cancelledAt: null },
          }),
        args.tenantId,
      );
      throw err;
    }

    try {
      await this.issue({
        tenantId: args.tenantId,
        userId: args.userId,
        invoiceId: rectificationId,
        meta: args.meta,
      });
      // Compensada con la original (que no se cobró): no queda nada que
      // cobrar ni que devolver, así que no cuenta como pendiente ni vence.
      await this.prisma.withTenant(async (tx) => {
        const r = await tx.invoice.findUniqueOrThrow({
          where: { id: rectificationId },
          select: { total: true },
        });
        await tx.invoice.updateMany({
          where: { id: rectificationId, status: 'issued' },
          data: { status: 'paid', amountPaid: r.total, paidAt: new Date(), dueDate: null },
        });
      }, args.tenantId);
    } catch (err) {
      // La rectificativa queda en borrador enlazada a la original: el staff la
      // ve y la emite a mano. La original ya no se cobra.
      this.logger.error(
        `[invoices] rectificativa ${rectificationId} de ${original.id} sin emitir: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.cancelled_with_rectification',
      entityType: 'Invoice',
      entityId: original.id,
      changes: { reason, rectificationId },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    await this.releaseConsumedBenefits(args.tenantId, original.id);
    await this.cancelOrphanLateFee(args, original.id, original.invoiceNumber);
    this.events.emit(DOMAIN_EVENTS.invoice_voided, {
      tenantId: args.tenantId,
      invoiceId: original.id,
    } satisfies InvoiceVoidedPayload);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findUniqueOrThrow({
          where: { id: original.id },
          include: this.includeRelations(),
        }),
      args.tenantId,
    );
    return this.toDto(updated);
  }

  /**
   * Anula una factura emitida por error: de prueba, duplicada o de una
   * operación que no existió (art. 11 del RRSIF; FAQ de la AEAT, n.º 17.2.d).
   * Se genera su registro de anulación (sin registro previo si la AEAT no la
   * tenía) y la factura queda `cancelled`, fuera de libros e informes.
   *
   * Es excepcional: si la operación existió, lo que toca es rectificar. Por eso
   * solo con una factura sin cobros, sin rectificar y que no sea rectificativa.
   */
  async void(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    facilityScope?: string[] | null;
    input: VoidInvoiceInput;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    if (existing.kind === 'legacy_balance') {
      throw new BadRequestException({
        code: 'not_an_invoice',
        message: 'Un saldo del sistema anterior no es una factura: se anula con «Anular saldo»',
      });
    }
    if (existing.kind === 'deposit_receipt') {
      throw new BadRequestException({
        code: 'not_an_invoice',
        message: 'Un justificante de fianza no es una factura: se anula con «Anular»',
      });
    }
    if (existing.issuedBy === 'holded') {
      throw new BadRequestException({
        code: 'issued_by_holded',
        message: 'Esta factura la emitió Holded: anúlala allí',
      });
    }
    const reason = args.input.reason.trim();
    const done = await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, args.invoiceId);
      const fresh = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        select: {
          status: true,
          invoiceType: true,
          amountPaid: true,
          withholdingAmount: true,
          ownerId: true,
          issueDate: true,
          rectifiedBy: { where: { status: { not: 'cancelled' } }, select: { id: true } },
        },
      });
      // Anular por error saca la factura del libro: no en un trimestre cerrado
      // (ahí se corrige con una rectificativa).
      await assertFiscalPeriodOpen(tx, [fresh.issueDate], 'sus facturas: emite una rectificativa');
      if (fresh.status !== 'issued' && fresh.status !== 'overdue') {
        throw new BadRequestException({
          code: 'invoice_not_voidable',
          message:
            fresh.status === 'cancelled' || fresh.status === 'rectified'
              ? 'La factura ya está anulada'
              : fresh.status === 'draft'
                ? 'Un borrador no se anula así: cancélalo'
                : 'Una factura cobrada no se anula: si la operación no existió, devuelve el cobro y vuelve a intentarlo',
        });
      }
      if (fresh.invoiceType !== 'F1' && fresh.invoiceType !== 'F2') {
        throw new BadRequestException({
          code: 'invoice_not_voidable',
          message: 'Una rectificativa no se anula así: emite otra rectificativa',
        });
      }
      if (fresh.rectifiedBy.length > 0) {
        throw new BadRequestException({
          code: 'invoice_rectified',
          message: 'Esta factura tiene una rectificativa: lo que haya que corregir, con otra',
        });
      }
      // La retención de IRPF no es un cobro: no impide anular.
      if (isGreaterThan(subtractAmounts(fresh.amountPaid, fresh.withholdingAmount), 0)) {
        throw new BadRequestException({
          code: 'invoice_has_payments',
          message: 'La factura tiene cobros: devuélvelos antes de anularla',
        });
      }
      const inFlight = await tx.payment.count({
        where: { invoiceId: args.invoiceId, status: { in: ['pending', 'processing'] } },
      });
      if (inFlight > 0) {
        throw new ConflictException({
          code: 'payment_in_progress',
          message: 'Hay un cobro en curso para esta factura: espera a que se resuelva',
        });
      }
      await assertNotInSepaRemittance(tx, args.invoiceId);

      // Con Veri*Factu: el registro de anulación, encadenado como cualquier otro.
      const latest = await this.verifactuRecords.latest(tx, args.invoiceId);
      if (latest) {
        if (latest.status === 'pending' || latest.status === 'error') {
          throw new ConflictException({
            code: 'verifactu_record_pending',
            message:
              'La factura se está enviando a la AEAT: espera a que responda y vuelve a intentarlo',
          });
        }
        const registered =
          (await tx.verifactuRecord.count({
            where: {
              invoiceId: args.invoiceId,
              kind: 'alta',
              status: { in: ['accepted', 'accepted_with_warnings'] },
            },
          })) > 0;
        await this.verifactuRecords.createAnulacion(tx, {
          tenantId: args.tenantId,
          invoiceId: args.invoiceId,
          ownerId: fresh.ownerId,
          sinRegistroPrevio: !registered,
          reason,
          userId: args.userId,
        });
      }
      const now = new Date();
      await tx.invoice.update({
        where: { id: args.invoiceId },
        data: {
          status: 'cancelled',
          cancelledAt: now,
          voidedAt: now,
          voidReason: reason,
          voidedByUserId: args.userId,
        },
      });
      if (latest) await this.verifactuRecords.syncInvoices(tx, [args.invoiceId]);
      return { record: Boolean(latest), ownerId: fresh.ownerId };
    }, args.tenantId);

    if (done.record) await this.verifactuDispatcher.schedule(args.tenantId, done.ownerId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.voided',
      entityType: 'Invoice',
      entityId: args.invoiceId,
      changes: { reason, verifactu: done.record },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    await this.releaseConsumedBenefits(args.tenantId, args.invoiceId);
    await this.cancelOrphanLateFee(args, args.invoiceId, existing.invoiceNumber);
    // La copia de Holded se anula; el acceso cortado por esta deuda vuelve.
    this.events.emit(DOMAIN_EVENTS.invoice_cancelled, {
      tenantId: args.tenantId,
      invoiceId: args.invoiceId,
    } satisfies InvoiceCancelledPayload);
    this.events.emit(DOMAIN_EVENTS.invoice_voided, {
      tenantId: args.tenantId,
      invoiceId: args.invoiceId,
    } satisfies InvoiceVoidedPayload);
    // El PDF sale con la marca «Anulada».
    this.events.emit(INVOICE_PDF_REQUESTED, {
      tenantId: args.tenantId,
      invoiceId: args.invoiceId,
      refresh: true,
    } satisfies InvoicePdfRequestedPayload);
    return this.toDto(await this.findOrThrow(args.tenantId, args.invoiceId));
  }

  /**
   * Lo que gastó la factura al crearse vuelve al contrato: el mes gratis de una
   * promoción, el saldo a favor (señal) y la recompensa por recomendar. Una vez.
   */
  private async releaseConsumedBenefits(tenantId: string, invoiceId: string): Promise<void> {
    await this.prisma.withTenant(async (tx) => {
      const row = await tx.invoice.findUnique({
        where: { id: invoiceId },
        select: { contractId: true, consumedBenefits: true },
      });
      if (!row) return;
      const benefits = (row.consumedBenefits ?? null) as ConsumedBenefits | null;
      if (row.contractId && benefits) {
        const creditCents = benefits.creditCents ?? 0;
        await tx.contract.update({
          where: { id: row.contractId },
          data: {
            ...(benefits.freeMonth ? { freeMonthsRemaining: { increment: 1 } } : {}),
            ...(creditCents > 0
              ? {
                  pendingCreditAmount: { increment: creditCents / 100 },
                  ...(benefits.creditReason ? { pendingCreditReason: benefits.creditReason } : {}),
                }
              : {}),
          },
        });
      }
      if (benefits) {
        await tx.invoice.update({
          where: { id: invoiceId },
          data: { consumedBenefits: Prisma.DbNull },
        });
      }
      // La recompensa por recomendar vuelve a estar pendiente para la siguiente.
      await tx.referral.updateMany({
        where: { rewardInvoiceId: invoiceId },
        data: { rewardAppliedAt: null, rewardInvoiceId: null },
      });
    }, tenantId);
  }

  /** Anulada la factura, su recargo por mora sin cobrar deja de tener sentido. */
  private async cancelOrphanLateFee(
    args: { tenantId: string; userId: string | null; meta: RequestMeta },
    originalId: string,
    originalNumber: string,
  ): Promise<void> {
    const fee = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: {
            lateFeeForInvoiceId: originalId,
            status: { in: ['draft', 'issued', 'overdue'] },
            deletedAt: null,
          },
          select: { id: true, amountPaid: true },
        }),
      args.tenantId,
    );
    if (!fee || Number(fee.amountPaid) > 0) return;
    try {
      await this.cancel({
        tenantId: args.tenantId,
        userId: args.userId,
        invoiceId: fee.id,
        input: { reason: `Anulada la factura ${originalNumber}` },
        meta: args.meta,
      });
    } catch (err) {
      this.logger.warn(
        `[invoices] recargo ${fee.id} de ${originalId} sin anular: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Envío real a la AEAT: una factura completa o rectificativa necesita un
   * destinatario identificado (NIF español válido, o documento extranjero
   * con país). Una simplificada (F2) o su rectificativa (R5), no: su registro
   * va sin destinatario.
   */
  private async assertRecipientIdentifiable(
    tx: Prisma.TransactionClient,
    invoice: { invoiceType: string; customerId: string | null },
  ): Promise<void> {
    const row = invoice.customerId
      ? await tx.customer.findUnique({
          where: { id: invoice.customerId },
          select: BILL_TO_SELECT,
        })
      : null;
    this.assertPartyIdentifiable(invoice.invoiceType, row ? billToParty(row) : null);
  }

  private assertPartyIdentifiable(invoiceType: string, c: InvoiceRecipientData | null): void {
    if (isSimplifiedInvoice(invoiceType)) return;
    if (!c) {
      throw new BadRequestException({
        code: 'customer_required',
        message: 'Una factura completa necesita un cliente identificado',
      });
    }
    const doc = (c.documentNumber ?? '').trim();
    const spanish = (c.country ?? 'ES').toUpperCase() === 'ES';
    if (!doc || (spanish && !isValidSpanishTaxId(doc))) {
      throw new BadRequestException({
        code: 'customer_tax_id_required',
        message:
          'El cliente no tiene un NIF/NIE válido: complétalo en su ficha (o emite una factura simplificada si no supera 400 €)',
      });
    }
  }

  /** Marca una factura como pagada manualmente (cobro en efectivo, transferencia...). */
  async markPaidManually(args: ManualPaymentArgs): Promise<InvoiceDto> {
    if (args.input.includeBundledDeposit) return this.markPaidWithDeposit(args);
    return (await this.registerManualPayment(args)).invoice;
  }

  /**
   * Cobro a mano de una factura y de la fianza que va con ella (primer pago de
   * un contrato), con la misma forma de pago: la fianza solo si la factura
   * queda pagada del todo. Un solo aviso al inquilino, por el total.
   */
  private async markPaidWithDeposit(args: ManualPaymentArgs): Promise<InvoiceDto> {
    const receipts = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findMany({
          where: {
            tenantId: args.tenantId,
            bundledWithInvoiceId: args.invoiceId,
            kind: 'deposit_receipt',
            deletedAt: null,
            ...PAYABLE_INVOICE_WHERE,
          },
          select: { id: true, total: true, amountPaid: true },
        }),
      args.tenantId,
    );
    const { includeBundledDeposit: _include, ...input } = args.input;
    if (receipts.length === 0) {
      return (await this.registerManualPayment({ ...args, input })).invoice;
    }
    const head = await this.registerManualPayment({ ...args, input, silentPaidEvent: true });
    if (head.invoice.status !== 'paid') return head.invoice;
    for (const r of receipts) {
      const pending = subtractAmounts(r.total, r.amountPaid);
      if (pending <= 0) continue;
      await this.registerManualPayment({
        ...args,
        invoiceId: r.id,
        rejectDuplicate: false,
        silentPaidEvent: true,
        input: { ...input, amount: pending },
      });
    }
    await this.emitPaidEvent(args.tenantId, args.invoiceId);
    return this.detail(args.tenantId, args.invoiceId, args.facilityScope);
  }

  /** Igual que `markPaidManually`, y además devuelve el cobro creado. */
  async registerManualPayment(
    args: ManualPaymentArgs,
  ): Promise<{ invoice: InvoiceDto; paymentId: string }> {
    // Alcance por local y existencia (fuera de la transacción: solo lectura).
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    const amount = args.input.amount;
    const paidAt = args.input.paidAt ? new Date(args.input.paidAt) : new Date();
    // Un cobro no se registra en el futuro (unos minutos de margen por el reloj).
    if (paidAt.getTime() > Date.now() + 10 * 60_000) {
      throw new BadRequestException({
        code: 'paid_at_in_future',
        message: 'La fecha del cobro no puede ser futura',
      });
    }
    // Primera factura de una reserva online: se emite al cobrarse (con la fecha
    // de hoy). Antes se comprueba el cobro entero: si no se admite, no queda una
    // factura emitida y numerada sin él.
    const strict = args.rejectDuplicate === true;
    let issueError: unknown = null;
    if (existing.status === 'draft' && existing.issueOnPayment) {
      const issueFirst = await this.prisma.withTenant(async (tx) => {
        await lockInvoiceRow(tx, args.invoiceId);
        const fresh = await tx.invoice.findUniqueOrThrow({
          where: { id: args.invoiceId },
          include: { items: true },
        });
        if (fresh.status !== 'draft') return false;
        await this.assertNoteNotApplied(tx, args);
        const plan = await this.assertManualPaymentFits(tx, args, paidAt, fresh);
        return !plan.beforeIssue;
      }, args.tenantId);
      if (issueFirst) {
        try {
          await this.issueOnPaymentReceived({
            tenantId: args.tenantId,
            invoiceId: args.invoiceId,
            userId: args.userId,
          });
        } catch (err) {
          // Quien lo registra a mano ve el motivo y lo repite. El dinero que ya
          // entró por otra vía se guarda igual, en el borrador.
          if (strict) throw err;
          issueError = err;
        }
      }
    }
    let total = 0;
    let fullyPaid = false;
    let paymentId = '';
    // El cobro entra antes que la factura: queda en el borrador.
    let onDraft = false;

    // Todas las comprobaciones de importe se hacen DENTRO de la transacción,
    // sobre la fila bloqueada: dos cobros a la vez (Redsys + el staff, remesa SEPA
    // + conciliación N43…) se serializan y el segundo ve lo que ya cobró el
    // primero, en vez de calcular con una lectura vieja (dos pagos registrados y
    // el «pagado» sumado de menos, o un sobrecobro que pasa el control).
    const register = async (tx: Prisma.TransactionClient) => {
      await lockInvoiceRow(tx, args.invoiceId);
      await this.assertNoteNotApplied(tx, args);
      const fresh = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        include: { items: true },
      });
      onDraft = !strict && !args.joinTx && fresh.status === 'draft' && fresh.issueOnPayment;
      if (fresh.status !== 'issued' && fresh.status !== 'overdue' && !onDraft) {
        throw new BadRequestException({
          code: 'invoice_not_payable',
          message: 'La factura no esta en estado pagable',
        });
      }
      total = Number(fresh.total);
      const fits = await this.assertManualPaymentFits(tx, args, paidAt, fresh);
      const { newPaid } = fits;
      fullyPaid = fits.fullyPaid;
      // También en una F2 sin destinatario (pago sin cliente): así cuenta en
      // lo cobrado y en el cierre de caja.
      const created = await tx.payment.create({
        data: {
          tenantId: args.tenantId,
          invoiceId: args.invoiceId,
          customerId: fresh.customerId ?? null,
          amount,
          methodType: args.input.methodType,
          gateway: 'manual',
          status: 'succeeded',
          paidAt,
          notes: args.input.notes?.trim() || null,
        },
        select: { id: true },
      });
      paymentId = created.id;
      await args.onRegistered?.(tx, paymentId);
      return tx.invoice.update({
        where: { id: args.invoiceId },
        data: {
          amountPaid: newPaid,
          ...(fullyPaid && !onDraft ? { status: 'paid', paidAt } : {}),
        },
        include: this.includeRelations(),
      });
    };
    const updated = args.joinTx
      ? await register(args.joinTx.tx)
      : await this.prisma.withTenant(register, args.tenantId);

    const announce = async (): Promise<void> => {
      await this.audit.write({
        tenantId: args.tenantId,
        userId: args.userId,
        action: fullyPaid ? 'invoice.paid' : 'invoice.partial_payment',
        entityType: 'Invoice',
        entityId: args.invoiceId,
        changes: { amount, methodType: args.input.methodType },
        ipAddress: args.meta.ipAddress ?? null,
        userAgent: args.meta.userAgent ?? null,
      });
      // En un borrador, el aviso de pagada lo da la emisión.
      if (fullyPaid && !onDraft && !args.silentPaidEvent) {
        const payload: DomainEventPayload = {
          tenantId: args.tenantId,
          entityType: 'invoice',
          entityId: args.invoiceId,
          customerId: existing.customerId,
          recipientEmail: null,
          scope: {
            invoice: {
              number: updated.invoiceNumber,
              total: total.toFixed(2),
              paidAt: paidAt.toISOString(),
            },
          },
        };
        this.events.emit(DOMAIN_EVENTS.invoice_paid, payload);
      }
    };
    // Un cobro que confirma el banco (Redsys, remesa, extracto) de un contrato
    // que se canceló mientras estaba en curso.
    const confirmedByBank = !strict && args.input.overridePaymentInFlight === true;
    const announceAll = async (): Promise<void> => {
      await announce();
      if (confirmedByBank) {
        await noticeCancelledContractCharge(
          this.prisma,
          this.events,
          args.tenantId,
          args.invoiceId,
        );
      }
    };
    if (args.joinTx) args.joinTx.afterCommit.push(announceAll);
    else await announceAll();
    if (onDraft) {
      if (!issueError) {
        await this.issueOnPaymentReceived({
          tenantId: args.tenantId,
          invoiceId: args.invoiceId,
          userId: args.userId,
          ...(args.silentPaidEvent ? { silentPaidEvent: true } : {}),
        }).catch((err: unknown) => {
          issueError = err ?? new Error('emisión fallida');
        });
      }
      if (issueError) {
        await this.noticePaidWithoutInvoice(args.tenantId, args.invoiceId, issueError);
      }
      return { invoice: await this.detail(args.tenantId, args.invoiceId), paymentId };
    }
    return { invoice: this.toDto(updated), paymentId };
  }

  /** Cobro identificado por su nota (`onceByNote`): 409 si ya está en la factura. */
  private async assertNoteNotApplied(
    tx: Prisma.TransactionClient,
    args: ManualPaymentArgs,
  ): Promise<void> {
    if (!args.onceByNote || !args.input.notes) return;
    const applied = await tx.payment.count({
      where: { invoiceId: args.invoiceId, gateway: 'manual', notes: args.input.notes.trim() },
    });
    if (applied === 0) return;
    throw new ConflictException({
      code: 'payment_already_applied',
      message: 'Ese cobro ya está registrado en la factura',
    });
  }

  /**
   * ¿Admite la factura este cobro a mano? Con la fila bloqueada. En un borrador
   * que se emite al cobrarse cuenta lo que descontará la emisión.
   */
  private async assertManualPaymentFits(
    tx: Prisma.TransactionClient,
    args: ManualPaymentArgs,
    paidAt: Date,
    invoice: Invoice & { items: InvoiceItem[] },
  ): Promise<{ newPaid: number; fullyPaid: boolean; beforeIssue: boolean }> {
    const { amount } = args.input;
    const total = Number(invoice.total);
    const newPaid = addAmounts(invoice.amountPaid, amount);
    let discountCents = invoice.status === 'draft' ? await this.discountOnIssue(tx, invoice) : 0;
    // Ya se ha cobrado el total sin esos descuentos: se guarda antes de emitir y
    // la factura sale pagada (el saldo a favor queda para la siguiente).
    const beforeIssue =
      discountCents > 0 && args.rejectDuplicate !== true && toCents(newPaid) === toCents(total);
    if (beforeIssue) discountCents = 0;
    // Efectivo en un día con la caja ya cerrada: el arqueo dejaría de cuadrar.
    if (args.input.methodType === 'cash') {
      await assertCashDayOpen(tx, {
        tenantId: args.tenantId,
        facilityId: await invoiceFacilityId(tx, args.invoiceId),
        at: [paidAt],
        what: 'un cobro en efectivo',
      });
    }
    const covered = toCents(newPaid) + discountCents;
    if (covered > toCents(total)) {
      throw new BadRequestException({
        code: 'overpayment',
        message: 'El importe excede el pendiente',
      });
    }
    const fullyPaid = covered >= toCents(total);
    if (args.rejectDuplicate) {
      const twin = await tx.payment.findFirst({
        where: {
          invoiceId: args.invoiceId,
          gateway: 'manual',
          status: 'succeeded',
          amount,
          methodType: args.input.methodType,
          createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (twin) {
        throw new ConflictException({
          code: 'duplicate_payment',
          message:
            'Este cobro ya se ha registrado hace un momento. Si es otro, espera unos segundos.',
        });
      }
    }
    // Anti-doble-cobro: si hay un adeudo SEPA/tarjeta en curso (`processing`/
    // `pending`) sobre la factura, marcar pagado a mano lo cobraría dos veces
    // (el webhook confirmará el adeudo después). Se bloquea salvo marca explícita.
    if (!args.input.overridePaymentInFlight) {
      const gatewayInFlight = await tx.payment.count({
        where: {
          invoiceId: args.invoiceId,
          // También Redsys: un cobro con tarjeta guardada sin respuesta del
          // banco puede acabar cobrado (lo confirma su notificación).
          gateway: { in: ['stripe', 'gocardless', 'redsys'] },
          status: { in: ['pending', 'processing'] },
        },
      });
      if (gatewayInFlight > 0) {
        throw new ConflictException({
          code: 'gateway_payment_in_progress',
          message:
            'Hay un adeudo SEPA/tarjeta en curso para esta factura. Confirma "pagar de otra forma" para registrar el cobro manual.',
        });
      }
    }
    if (!args.input.allowInSepaRemittance) {
      await assertNotInSepaRemittance(tx, args.invoiceId);
    }
    // Pagos parciales solo en efectivo: por cualquier otra vía la factura se
    // salda de una vez (evita cobros parciales fantasma por pasarela/transferencia).
    // Excepciones: cobros bancarios reales ya confirmados (N43/SEPA) con
    // `allowPartialNonCash`, y las cuotas de un plan de pagos activo (se
    // pagan por transferencia o Bizum, como se le dijo al inquilino).
    if (
      !fullyPaid &&
      args.input.methodType !== 'cash' &&
      !args.input.allowPartialNonCash &&
      !(await invoiceInActivePlan(tx, args.invoiceId))
    ) {
      throw new BadRequestException({
        code: 'partial_only_cash',
        message: 'Solo se admiten pagos parciales en efectivo; por otra vía debe saldarse el total',
      });
    }
    return { newPaid, fullyPaid, beforeIssue };
  }

  /** Ha entrado un cobro y su factura no se pudo emitir: el equipo tiene que saberlo. */
  private async noticePaidWithoutInvoice(
    tenantId: string,
    invoiceId: string,
    err: unknown,
  ): Promise<void> {
    const reason = this.errorMessage(err).replace(/\.$/, '');
    this.logger.error(`[invoices] cobro guardado sin poder emitir ${invoiceId}: ${reason}`);
    await this.events
      .emitAsync(DOMAIN_EVENTS.staff_notice, {
        tenantId,
        type: 'invoice.issue_after_payment_failed',
        title: 'Cobro recibido sin factura emitida',
        body: `El cobro está registrado, pero la factura no se pudo emitir: ${reason}. Corrígelo y emítela: quedará pagada. No la vuelvas a cobrar.`,
        link: `/invoices/${invoiceId}`,
        invoiceId,
      } satisfies StaffNoticePayload)
      .catch(() => undefined);
  }

  /**
   * Aviso de pagado de una factura cobrada junto a su fianza (`silentPaidEvent`):
   * uno solo, cuando las dos ya están pagadas (correo por el total y acceso).
   */
  async emitPaidEvent(tenantId: string, invoiceId: string): Promise<void> {
    const inv = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: { id: invoiceId, tenantId, status: 'paid', deletedAt: null },
          select: { invoiceNumber: true, total: true, paidAt: true, customerId: true },
        }),
      tenantId,
    );
    if (!inv) return;
    this.events.emit(DOMAIN_EVENTS.invoice_paid, {
      tenantId,
      entityType: 'invoice',
      entityId: invoiceId,
      customerId: inv.customerId,
      recipientEmail: null,
      scope: {
        invoice: {
          number: inv.invoiceNumber,
          total: Number(inv.total).toFixed(2),
          paidAt: (inv.paidAt ?? new Date()).toISOString(),
        },
      },
    } satisfies DomainEventPayload);
  }

  /**
   * Revierte un cobro (p. ej. una **devolución SEPA** detectada en la
   * conciliación N43): resta el importe de `amountPaid`, marca los pagos con
   * éxito como fallidos y devuelve la factura a `overdue`/`issued`. Mismo patrón
   * que el revert de disputas Stripe.
   */
  async revertPayment(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    amount: number;
    reason: string;
    facilityScope?: string[] | null;
    /** Revertir exactamente este cobro (si no, se elige por importe). */
    paymentId?: string;
    /**
     * Deshacer un cobro registrado por error (p. ej. una conciliación
     * automática): no cuenta como recibo devuelto.
     */
    undo?: boolean;
    /** Cuándo lo devolvió el banco (por defecto, ahora). */
    returnedAt?: Date;
    /** Código de devolución SEPA (AM04, MD06…), si se sabe. */
    returnCode?: string | null;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    let revertedStatus: InvoiceStatus = 'issued';
    let backToOverdue = false;
    let revertedIds: string[] = [];

    const updated = await this.prisma.withTenant(async (tx) => {
      // Fila bloqueada + lectura fresca: dos devoluciones a la vez no restan
      // dos veces sobre el mismo «pagado».
      await lockInvoiceRow(tx, args.invoiceId);
      const existing = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        select: { amountPaid: true, status: true, dueDate: true },
      });
      if (Number(existing.amountPaid) <= 0) {
        throw new BadRequestException({
          code: 'nothing_to_revert',
          message: 'La factura no tiene cobros que revertir',
        });
      }
      const newPaid = Math.max(0, subtractAmounts(existing.amountPaid, args.amount));
      const wasPaid = existing.status === 'paid';
      revertedStatus = wasPaid
        ? existing.dueDate && existing.dueDate.getTime() < Date.now()
          ? 'overdue'
          : 'issued'
        : existing.status;
      // Pagada → vencida otra vez (no al deshacer un cobro registrado por error).
      backToOverdue = wasPaid && revertedStatus === 'overdue' && !args.undo;
      // Solo el cobro devuelto pasa a fallido (antes, todos los de la
      // factura): primero uno del mismo importe; si no, los más recientes
      // que quepan en lo devuelto.
      const live = await tx.payment.findMany({
        where: {
          invoiceId: args.invoiceId,
          status: 'succeeded',
          methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
        },
        orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
        select: { id: true, amount: true, methodType: true, paidAt: true },
      });
      const target = toCents(args.amount);
      const exact = args.paymentId
        ? live.find((p) => p.id === args.paymentId)
        : live.find((p) => toCents(p.amount) === target);
      if (args.paymentId && !exact) {
        throw new BadRequestException({
          code: 'payment_not_found',
          message: 'Ese cobro ya no está en la factura',
        });
      }
      // Deshacer uno en efectivo cambia el arqueo del día en que se cobró.
      if (args.undo && exact?.methodType === 'cash') {
        await assertCashDayOpen(tx, {
          tenantId: args.tenantId,
          facilityId: await invoiceFacilityId(tx, args.invoiceId),
          at: [exact.paidAt],
          what: 'un cobro en efectivo',
        });
      }
      const reverted: string[] = [];
      if (exact) {
        reverted.push(exact.id);
      } else {
        let left = target;
        for (const p of live) {
          const cents = toCents(p.amount);
          if (cents > left) continue;
          reverted.push(p.id);
          left -= cents;
          if (left <= 0) break;
        }
      }
      revertedIds = reverted;
      if (reverted.length > 0) {
        await tx.payment.updateMany({
          where: { id: { in: reverted } },
          data: {
            status: 'failed',
            failureReason: args.reason,
            ...(args.undo ? {} : { returnedAt: args.returnedAt ?? new Date() }),
            ...(args.returnCode && !args.undo ? { returnCode: args.returnCode } : {}),
          },
        });
      }
      return tx.invoice.update({
        where: { id: args.invoiceId },
        data: {
          amountPaid: newPaid,
          status: revertedStatus,
          ...(wasPaid ? { paidAt: null } : {}),
        },
        include: this.includeRelations(),
      });
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: args.undo ? 'invoice.payment_undone' : 'invoice.payment_reverted',
      entityType: 'Invoice',
      entityId: args.invoiceId,
      // Qué cobros: la ficha marca así los deshechos.
      changes: {
        amount: args.amount,
        reason: args.reason,
        revertedStatus,
        paymentIds: revertedIds,
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    // Cobro devuelto: el escalado de impagos empieza de cero desde hoy.
    if (backToOverdue) {
      this.events.emit(DOMAIN_EVENTS.invoice_payment_reverted, {
        tenantId: args.tenantId,
        invoiceId: args.invoiceId,
      } satisfies InvoicePaymentRevertedPayload);
    }
    return this.toDto(updated);
  }

  /**
   * Un cobro por banco (transferencia o domiciliación registrada a mano) que el
   * banco devolvió, sin fichero N43: la factura vuelve a quedar pendiente y la
   * devolución sale en Recibos devueltos con su código.
   */
  async markPaymentReturned(args: {
    tenantId: string;
    userId: string;
    invoiceId: string;
    paymentId: string;
    input: MarkPaymentReturnedInput;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    const { payment, tz } = await this.prisma.withTenant(async (tx) => {
      const [payment, tenant] = await Promise.all([
        tx.payment.findFirst({
          where: { id: args.paymentId, invoiceId: args.invoiceId },
          select: { id: true, amount: true, status: true, methodType: true, gateway: true },
        }),
        tx.tenant.findFirst({ where: { id: args.tenantId }, select: { timezone: true } }),
      ]);
      return { payment, tz: tenant?.timezone ?? 'Europe/Madrid' };
    }, args.tenantId);
    if (!payment) {
      throw new NotFoundException({ code: 'payment_not_found', message: 'Cobro no encontrado' });
    }
    // Lo que se cobra por la pasarela (tarjeta, GoCardless) lo devuelve su aviso.
    if (
      payment.gateway !== 'manual' ||
      (payment.methodType !== 'bank_transfer' && payment.methodType !== 'sepa_debit')
    ) {
      throw new BadRequestException({
        code: 'not_a_bank_payment',
        message: 'Solo se marca como devuelto un cobro por transferencia o domiciliación',
      });
    }
    if (payment.status !== 'succeeded') {
      throw new BadRequestException({
        code: 'nothing_to_revert',
        message: 'Ese cobro ya no cuenta: no hay nada que devolver',
      });
    }
    const today = todayInTimezone(tz).toISOString().slice(0, 10);
    const day = args.input.returnedOn ?? today;
    if (day > today) {
      throw new BadRequestException({
        code: 'invalid_returned_on',
        message: 'La fecha de la devolución no puede ser futura',
      });
    }
    // El día pedido a mediodía (hoy, ahora).
    const noon = new Date(zonedDayStart(day, tz).getTime() + 12 * 3_600_000);
    const returnedAt = day === today || noon.getTime() > Date.now() ? new Date() : noon;
    const detail =
      args.input.reason?.trim() || returnCodeLabel(args.input.returnCode ?? null) || null;
    const reason = detail ? `Devuelto por el banco: ${detail}` : 'Devuelto por el banco';
    const returnCode = args.input.returnCode ?? null;
    const updated = await this.revertPayment({
      tenantId: args.tenantId,
      userId: args.userId,
      invoiceId: args.invoiceId,
      amount: Number(payment.amount),
      paymentId: payment.id,
      reason,
      returnedAt,
      returnCode,
      ...(args.facilityScope !== undefined ? { facilityScope: args.facilityScope } : {}),
      meta: args.meta,
    });
    // Si era el adeudo de una remesa, el adeudo también queda devuelto (la
    // factura puede ir en otra remesa).
    await this.prisma.withTenant(async (tx) => {
      const item = await tx.sepaRemittanceItem.findFirst({
        where: { paymentId: payment.id, status: 'collected' },
        select: { id: true },
      });
      if (item) {
        await markSepaItemReturned(tx, args.invoiceId, { itemId: item.id, reason, returnCode });
      }
    }, args.tenantId);
    return updated;
  }

  /**
   * Gastos por un recibo devuelto (los de la plantilla del contrato): una
   * factura aparte, sin IVA (indemnización), una sola por devolución.
   */
  async createReturnFee(args: {
    tenantId: string;
    invoiceId: string;
    sourceId: string;
    facilityScope?: string[] | null;
    userId: string | null;
  }): Promise<InvoiceDto> {
    const { tenantId, invoiceId } = args;
    await this.findOrThrow(tenantId, invoiceId, args.facilityScope);
    const ctx = await this.prisma.withTenant(async (tx) => {
      const [original, tenant, payment, item, existing] = await Promise.all([
        tx.invoice.findFirst({
          where: { id: invoiceId },
          select: {
            invoiceNumber: true,
            customerId: true,
            contractId: true,
            ownerId: true,
            facilityId: true,
            productSale: { select: { facilityId: true } },
          },
        }),
        tx.tenant.findFirst({ where: { id: tenantId }, select: { returnedPaymentFee: true } }),
        tx.payment.findFirst({
          where: { id: args.sourceId, invoiceId, returnedAt: { not: null } },
          select: { id: true },
        }),
        tx.sepaRemittanceItem.findFirst({
          where: { id: args.sourceId, invoiceId, status: 'failed' },
          select: { id: true },
        }),
        tx.invoice.findFirst({
          where: { returnFeeSourceId: args.sourceId, status: { not: 'cancelled' } },
          select: { id: true },
        }),
      ]);
      return { original, tenant, source: payment ?? item, existing };
    }, tenantId);
    if (!ctx.original || !ctx.source) {
      throw new NotFoundException({
        code: 'returned_receipt_not_found',
        message: 'No hay una devolución de esa factura',
      });
    }
    const fee = Number(ctx.tenant?.returnedPaymentFee ?? 0);
    if (!(fee > 0)) {
      throw new BadRequestException({
        code: 'no_return_fee',
        message:
          'No hay gastos por recibo devuelto: ponlos en Configuración → Plantilla de contrato',
      });
    }
    if (!ctx.original.customerId) {
      throw new BadRequestException({
        code: 'customer_required',
        message: 'La factura no tiene inquilino al que cargar los gastos',
      });
    }
    if (ctx.existing) {
      throw new ConflictException({
        code: 'return_fee_already_applied',
        message: 'Esta devolución ya tiene sus gastos',
      });
    }
    // Lo emite el mismo emisor que la factura devuelta (el propietario, si lo hay).
    const ownerId = ctx.original.ownerId;
    const series = ownerId ? null : await this.series.getDefault(tenantId);
    if (!ownerId && !series) {
      throw new BadRequestException({
        code: 'no_default_series',
        message: 'No hay serie de facturación por defecto',
      });
    }
    const created = await this.create({
      tenantId,
      userId: args.userId,
      ownerId,
      input: {
        invoiceType: 'F1',
        customerId: ctx.original.customerId,
        ...(ctx.original.contractId
          ? { contractId: ctx.original.contractId }
          : { facilityId: invoiceFacilityOf(ctx.original) }),
        ...(series ? { seriesId: series.id } : {}),
        items: [
          {
            description: `Gastos por recibo devuelto — factura ${ctx.original.invoiceNumber}`,
            quantity: 1,
            unitPrice: fee,
            taxRate: 0,
          },
        ],
        verifactuMode: 'verifactu',
      },
      meta: {},
    });
    // El índice único decide si dos peticiones a la vez crean dos facturas.
    try {
      await this.prisma.withTenant(
        (tx) =>
          tx.invoice.update({
            where: { id: created.id },
            data: { returnFeeSourceId: args.sourceId },
          }),
        tenantId,
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        await this.cancel({
          tenantId,
          userId: args.userId,
          invoiceId: created.id,
          ...(args.facilityScope !== undefined ? { facilityScope: args.facilityScope } : {}),
          input: { reason: 'Gastos duplicados (carrera con otra petición)' },
          meta: {},
        }).catch(() => undefined);
        throw new ConflictException({
          code: 'return_fee_already_applied',
          message: 'Esta devolución ya tiene sus gastos',
        });
      }
      throw err;
    }
    try {
      return await this.issue({ tenantId, userId: args.userId, invoiceId: created.id, meta: {} });
    } catch (err) {
      // Sin emitir: se desengancha y se anula para poder volver a aplicarlos.
      await this.prisma
        .withTenant(
          (tx) =>
            tx.invoice.updateMany({
              where: { id: created.id, status: 'draft' },
              data: { returnFeeSourceId: null, status: 'cancelled', cancelledAt: new Date() },
            }),
          tenantId,
        )
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Vuelve a dar por bueno un cobro revertido: una devolución registrada por
   * error en la conciliación bancaria o una disputa de tarjeta que se ganó. El
   * cobro vuelve a «cobrado» y suma otra vez a la factura (que, si queda
   * saldada, pasa a pagada y avisa como cualquier cobro).
   */
  async restorePayment(args: {
    tenantId: string;
    userId: string | null;
    invoiceId: string;
    paymentId: string;
    reason: string;
    meta: RequestMeta;
  }): Promise<InvoiceDto> {
    const existing = await this.findOrThrow(args.tenantId, args.invoiceId);
    let fullyPaid = false;
    let total = 0;
    let paidAt = new Date();
    const updated = await this.prisma.withTenant(async (tx) => {
      await lockInvoiceRow(tx, args.invoiceId);
      const payment = await tx.payment.findFirst({
        where: { id: args.paymentId, invoiceId: args.invoiceId, status: 'failed' },
        select: { amount: true, refundedAmount: true, paidAt: true },
      });
      if (!payment) {
        throw new BadRequestException({
          code: 'payment_not_reverted',
          message: 'Ese cobro no está revertido: no hay nada que restaurar',
        });
      }
      const fresh = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        select: { status: true, total: true, amountPaid: true },
      });
      if (!['issued', 'overdue', 'paid', 'partially_refunded'].includes(fresh.status)) {
        throw new ConflictException({
          code: 'invoice_not_payable',
          message: 'La factura ya no admite cobros (anulada, rectificada o devuelta)',
        });
      }
      total = Number(fresh.total);
      // Lo que se había devuelto antes de la disputa no vuelve.
      const newPaid = addAmounts(
        fresh.amountPaid,
        subtractAmounts(payment.amount, payment.refundedAmount),
      );
      if (isGreaterThan(newPaid, total)) {
        throw new ConflictException({
          code: 'overpayment',
          message:
            'La factura ya se ha cobrado de otra forma: este cobro no puede volver a contar. Devuelve la diferencia al inquilino.',
        });
      }
      fullyPaid = fresh.status !== 'partially_refunded' && isAtLeast(newPaid, total);
      paidAt = payment.paidAt ?? new Date();
      await tx.payment.update({
        where: { id: args.paymentId },
        data: {
          status: Number(payment.refundedAmount) > 0 ? 'partially_refunded' : 'succeeded',
          failureReason: null,
          returnedAt: null,
        },
      });
      return tx.invoice.update({
        where: { id: args.invoiceId },
        data: {
          amountPaid: newPaid,
          ...(fullyPaid ? { status: 'paid', paidAt } : {}),
        },
        include: this.includeRelations(),
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.payment_restored',
      entityType: 'Invoice',
      entityId: args.invoiceId,
      changes: { paymentId: args.paymentId, reason: args.reason },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    if (fullyPaid) {
      this.events.emit(DOMAIN_EVENTS.invoice_paid, {
        tenantId: args.tenantId,
        entityType: 'invoice',
        entityId: args.invoiceId,
        customerId: existing.customerId,
        recipientEmail: null,
        scope: {
          invoice: {
            number: updated.invoiceNumber,
            total: total.toFixed(2),
            paidAt: paidAt.toISOString(),
          },
        },
      } satisfies DomainEventPayload);
    }
    return this.toDto(updated);
  }

  async refund(args: {
    tenantId: string;
    /** null en los reembolsos automáticos (p. ej. suscripción devuelta en Stripe). */
    userId: string | null;
    invoiceId: string;
    facilityScope?: string[] | null;
    input: RefundInvoiceInput;
    meta: RequestMeta;
    /**
     * Uso interno: permite devolver un justificante de fianza (cancelación de
     * una reserva antes de la apertura). Desde el panel la fianza se devuelve
     * al liquidarla.
     */
    allowDepositReceipt?: boolean;
    /** Desde el panel: la misma devolución dos veces en unos segundos es un doble clic. */
    rejectDuplicate?: boolean;
    /**
     * La devolución va en la transacción de otra operación (cancelar una venta).
     * Solo para cobros que se devuelven a mano: con pasarela no vale, porque su
     * constancia se anota fuera. El rastro y la rectificativa salen al lanzar
     * `afterCommit`.
     */
    joinTx?: { tx: Prisma.TransactionClient; afterCommit: (() => Promise<void>)[] };
  }): Promise<InvoiceDto> {
    // Alcance por local y existencia (fuera de la transacción: solo lectura).
    await this.findOrThrow(args.tenantId, args.invoiceId, args.facilityScope);
    const excess = args.input.excess === true;
    const amount = args.input.amount;
    let fullyRefunded = false;
    let gatewayRefundId: string | null = null;
    let usedGateway = false;
    /** Cómo salió el dinero (null: saldo a favor, no sale nada). */
    let refundMethod: PaymentMethodType | null = null;

    // Todo el reembolso va en UNA transacción con la factura bloqueada, que
    // incluye la llamada a la pasarela: un doble clic (o dos personas a la vez)
    // espera al primero y ve lo ya reembolsado, en vez de devolver el dinero dos
    // veces. La clave de idempotencia cubre además un reintento tras un fallo de
    // red: la pasarela devuelve el mismo reembolso en vez de crear otro. Si la
    // pasarela devuelve el dinero pero el commit fallara, el webhook
    // `charge.refunded` lo sincroniza por delta.
    const run = async (tx: Prisma.TransactionClient) => {
      await lockInvoiceRow(tx, args.invoiceId);
      const existing = await tx.invoice.findUniqueOrThrow({
        where: { id: args.invoiceId },
        select: {
          status: true,
          total: true,
          amountPaid: true,
          amountRefunded: true,
          withholdingAmount: true,
          kind: true,
          contractId: true,
        },
      });
      // Lo cobrado de más que sigue sin devolver.
      const overpaid = await this.overpaidOf(tx, args.invoiceId, existing);
      if (excess) {
        if (args.input.method === 'credit') {
          throw new BadRequestException({
            code: 'excess_refund_no_credit',
            message: 'Lo cobrado de más se devuelve: no se deja como saldo a favor',
          });
        }
        if (overpaid <= 0) {
          throw new BadRequestException({
            code: 'nothing_overpaid',
            message: 'No hay nada cobrado de más en esta factura',
          });
        }
        if (toCents(amount) > overpaid) {
          throw new BadRequestException({
            code: 'over_refund',
            message: `El importe excede lo cobrado de más (${formatEur(overpaid / 100)})`,
          });
        }
      } else if (existing.kind === 'legacy_balance') {
        throw new BadRequestException({
          code: 'invoice_not_refundable',
          message:
            'Un saldo del sistema anterior no se reembolsa desde aquí: deshaz el cobro o devuélvelo a mano',
        });
      }
      if (!excess && existing.kind === 'deposit_receipt' && !args.allowDepositReceipt) {
        throw new BadRequestException({
          code: 'invoice_not_refundable',
          message: 'La fianza se devuelve al liquidarla desde el contrato',
        });
      }
      if (!excess && existing.status !== 'paid' && existing.status !== 'partially_refunded') {
        throw new BadRequestException({
          code: 'invoice_not_refundable',
          message: 'Solo se pueden reembolsar facturas pagadas',
        });
      }
      // Desde el panel, primero lo que sobra: una devolución normal lo
      // rectificaría como si se devolviera el servicio.
      if (!excess && overpaid > 0 && args.rejectDuplicate) {
        throw new BadRequestException({
          code: 'overpayment_pending_refund',
          message: `Hay ${formatEur(overpaid / 100)} cobrados de más: devuélvelos primero con «Devolver lo cobrado de más».`,
          details: { excess: overpaid / 100 },
        });
      }
      const total = Number(existing.total);
      const newRefunded = excess
        ? Number(existing.amountRefunded)
        : addAmounts(existing.amountRefunded, amount);
      // Se devuelve, como mucho, el dinero realmente cobrado (una
      // compensación con un abono no es dinero que devolver).
      const realPayments = await tx.payment.findMany({
        where: {
          invoiceId: args.invoiceId,
          status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
          methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
        },
        select: { amount: true },
      });
      const collectedCents =
        realPayments.reduce((sum, p) => sum + toCents(p.amount), 0) -
        (await this.excessRefundedCents(tx, args.invoiceId));
      if (!excess && (isGreaterThan(newRefunded, total) || toCents(newRefunded) > collectedCents)) {
        throw new BadRequestException({
          code: 'over_refund',
          message: 'El importe excede el cobrado',
        });
      }
      fullyRefunded = !excess && isAtLeast(newRefunded, total);
      if (args.rejectDuplicate) {
        const twin = await tx.invoiceRefund.findFirst({
          where: {
            invoiceId: args.invoiceId,
            amount,
            createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
          },
          select: { id: true },
        });
        if (twin) {
          throw new ConflictException({
            code: 'duplicate_refund',
            message:
              'Esta devolución ya se ha registrado hace un momento. Si es otra, espera unos segundos.',
          });
        }
      }

      // Si la factura se cobró por pasarela (Stripe/SEPA), devolvemos el dinero
      // DE VERDAD: el payment con `gatewayPaymentId` que tenga saldo reembolsable.
      // Con varios (cuotas de un plan), el más reciente en el que quepa.
      const gatewayPayments = await tx.payment.findMany({
        where: {
          invoiceId: args.invoiceId,
          gatewayPaymentId: { not: null },
          status: { in: ['succeeded', 'partially_refunded'] },
        },
        // Primero el que tenga una devolución sin confirmar.
        orderBy: [{ refundUnconfirmedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      });
      // Una devolución sin confirmar se repite en su mismo pago (misma clave)
      // antes de devolver nada de otro.
      const gatewayPayment =
        gatewayPayments.find((p) => unconfirmedRefund(p)) ??
        gatewayPayments.find(
          (p) => toCents(p.amount) - toCents(p.refundedAmount) >= toCents(amount),
        ) ??
        gatewayPayments[0] ??
        null;
      const unconfirmed = unconfirmedRefund(gatewayPayment);
      if (unconfirmed) assertRefundRepeats(unconfirmed, args.input);
      const severalCharges =
        gatewayPayments.length > 1
          ? ' La factura se cobró en varios pagos: devuélvelos de uno en uno.'
          : '';

      let via: 'gateway' | 'bank' | 'manual' | 'credit' = 'manual';
      let refundedPaymentId: string | null = null;
      if (args.input.method === 'credit') {
        // Saldo a favor: no sale dinero; su próxima factura lo descuenta.
        if (!existing.contractId) {
          throw new BadRequestException({
            code: 'credit_needs_contract',
            message: 'Solo se puede dejar como saldo a favor si la factura es de un contrato',
          });
        }
        await tx.contract.update({
          where: { id: existing.contractId },
          data: { creditBalance: { increment: amount } },
        });
        via = 'credit';
      } else if (
        gatewayPayment?.gatewayPaymentId &&
        gatewayPayment.gateway !== 'stripe' &&
        gatewayPayment.gateway !== 'gocardless'
      ) {
        // Redsys (tarjeta guardada): la app no puede devolver el dinero. Se
        // devuelve en el banco o en el panel del TPV y aquí se registra.
        if (!args.input.registeredExternally) {
          throw new BadRequestException({
            code: 'refund_needs_bank',
            message:
              'Este cobro se hizo con el TPV del banco: devuélvelo allí y después regístralo aquí.',
          });
        }
        const refundable = subtractAmounts(gatewayPayment.amount, gatewayPayment.refundedAmount);
        if (isGreaterThan(amount, refundable)) {
          throw new BadRequestException({
            code: 'over_refund_gateway',
            message: `El importe excede lo cobrado en ese pago.${severalCharges}`,
          });
        }
        const newPaymentRefunded = addAmounts(gatewayPayment.refundedAmount, amount);
        await tx.payment.update({
          where: { id: gatewayPayment.id },
          data: {
            refundedAmount: newPaymentRefunded,
            refundedAt: new Date(),
            status: isAtLeast(newPaymentRefunded, gatewayPayment.amount)
              ? 'refunded'
              : 'partially_refunded',
          },
        });
        via = 'bank';
        refundedPaymentId = gatewayPayment.id;
        refundMethod = gatewayPayment.methodType;
      } else if (gatewayPayment?.gatewayPaymentId) {
        const paymentRefundable = subtractAmounts(
          gatewayPayment.amount,
          gatewayPayment.refundedAmount,
        );
        if (isGreaterThan(amount, paymentRefundable)) {
          throw new BadRequestException({
            code: 'over_refund_gateway',
            message: `El importe excede lo cobrado por la pasarela para este pago.${severalCharges}`,
          });
        }
        const newPaymentRefunded = addAmounts(gatewayPayment.refundedAmount, amount);
        // Misma clave para el mismo reembolso del mismo pago (lo ya devuelto +
        // este importe): un reintento idéntico no crea un segundo reembolso.
        const idempotencyKey = `refund-${gatewayPayment.id}-${toCents(newPaymentRefunded)}`;
        // Stripe Connect: comisión de la plataforma que vuelve con este
        // reembolso, en proporción a lo devuelto de ESTE documento (la fianza
        // que iba en el mismo cargo no lleva comisión: no devuelve nada).
        const feeRefundCents =
          gatewayPayment.gateway === 'stripe' && gatewayPayment.stripeAccountId
            ? applicationFeeRefundCents({
                feeCents: toCents(gatewayPayment.applicationFeeAmount ?? 0),
                feeRefundedCents: toCents(gatewayPayment.applicationFeeRefunded),
                amountCents: toCents(gatewayPayment.amount),
                refundedAfterCents: toCents(newPaymentRefunded),
              })
            : 0;
        // Anotada ANTES de pedirla y fuera de esta transacción: si no llega la
        // respuesta (o se cae el proceso), consta que puede haberse hecho.
        const markUnconfirmed = (total: number | null) =>
          this.prisma.withTenant(
            (own) =>
              own.payment.update({
                where: { id: gatewayPayment.id },
                data: {
                  refundUnconfirmedTotal: total,
                  refundUnconfirmedAt: total === null ? null : new Date(),
                },
              }),
            args.tenantId,
          );
        if (!unconfirmed) await markUnconfirmed(newPaymentRefunded);
        const checkExisting = unconfirmed ? { checkExisting: true } : {};
        // GoCardless usa su propia API (SEPA, reembolso asíncrono); el resto
        // (Stripe) va por el `PAYMENT_GATEWAY` inyectado.
        const result =
          gatewayPayment.gateway === 'gocardless'
            ? await this.goCardlessCharge.refund({
                tenantId: args.tenantId,
                paymentId: gatewayPayment.gatewayPaymentId,
                amountCents: toCents(amount),
                // Suma total reembolsada del payment (incluido este) para la
                // salvaguarda `total_amount_confirmation` de GoCardless.
                totalAmountConfirmationCents: toCents(newPaymentRefunded),
                idempotencyKey,
                ...checkExisting,
                ...(args.input.reason ? { reason: args.input.reason } : {}),
              })
            : await this.gateway.refund({
                gatewayPaymentId: gatewayPayment.gatewayPaymentId,
                amountCents: toCents(amount),
                idempotencyKey,
                ...checkExisting,
                ...(args.input.reason ? { reason: args.input.reason } : {}),
                // Stripe Connect: el cobro está en la cuenta del tenant.
                ...(gatewayPayment.stripeAccountId
                  ? {
                      stripeAccount: gatewayPayment.stripeAccountId,
                      applicationFeeRefundCents: feeRefundCents,
                    }
                  : {}),
              });
        if (result.status === 'unknown') {
          throw new ConflictException({
            code: 'refund_unconfirmed',
            message: `No sabemos si la devolución de ${formatEur(amount)} se ha hecho: la pasarela no ha contestado. No la hagas por otra vía. Repítela aquí por el mismo importe dentro de un rato: si ya estaba hecha, no se devolverá dos veces.`,
            details: { amount },
          });
        }
        if (result.status === 'failed') {
          await markUnconfirmed(null);
          throw new BadRequestException({
            code: 'gateway_refund_failed',
            message: 'La pasarela rechazó el reembolso; no se ha devuelto el dinero',
          });
        }
        gatewayRefundId = result.gatewayRefundId;
        usedGateway = true;
        via = 'gateway';
        refundedPaymentId = gatewayPayment.id;
        refundMethod = gatewayPayment.methodType;
        if (result.applicationFeeRefundFailed) {
          this.events.emit(DOMAIN_EVENTS.platform_fee_refund_failed, {
            tenantId: args.tenantId,
            paymentId: gatewayPayment.id,
            invoiceId: args.invoiceId,
            amount: feeRefundCents / 100,
          } satisfies PlatformFeeRefundFailedPayload);
        }
        // `payment.refundedAmount` al día: el webhook `charge.refunded`
        // sincroniza por delta contra este campo, así no se cuenta dos veces.
        await tx.payment.update({
          where: { id: gatewayPayment.id },
          data: {
            refundUnconfirmedTotal: null,
            refundUnconfirmedAt: null,
            refundedAmount: newPaymentRefunded,
            refundedAt: new Date(),
            status: isAtLeast(newPaymentRefunded, gatewayPayment.amount)
              ? 'refunded'
              : 'partially_refunded',
          },
        });
        // Comisión devuelta: el total acumulado (lo de antes + este reembolso),
        // nunca a la baja. El aviso `application_fee.refunded` de Stripe pone
        // también su total: lleguen en el orden que lleguen, no se suma dos veces.
        if (result.applicationFeeRefundedCents) {
          const feeRefundedTotal =
            (toCents(gatewayPayment.applicationFeeRefunded) + result.applicationFeeRefundedCents) /
            100;
          await tx.$executeRaw`
              UPDATE payments
              SET application_fee_refunded = GREATEST(application_fee_refunded, ${feeRefundedTotal}::numeric)
              WHERE id = ${gatewayPayment.id}::uuid`;
        }
      } else {
        // Cobros a mano (efectivo, transferencia, Bizum, TPV del local): no hay
        // pasarela que devuelva el dinero; se anota en esos cobros (sin pasar
        // de lo cobrado en cada uno), empezando por los de la misma forma en
        // que se devuelve y por los más recientes.
        const manualPayments = await tx.payment.findMany({
          where: {
            invoiceId: args.invoiceId,
            gatewayPaymentId: null,
            status: { in: ['succeeded', 'partially_refunded'] },
            methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
          },
          orderBy: { createdAt: 'desc' },
        });
        const first = manualPayments[0];
        refundMethod =
          args.input.refundMethod ??
          (first && isManualPaymentMethod(first.methodType) ? first.methodType : 'bank_transfer');
        const ordered = [
          ...manualPayments.filter((p) => p.methodType === refundMethod),
          ...manualPayments.filter((p) => p.methodType !== refundMethod),
        ];
        let left = toCents(amount);
        for (const payment of ordered) {
          if (left <= 0) break;
          const room = toCents(payment.amount) - toCents(payment.refundedAmount);
          if (room <= 0) continue;
          const take = Math.min(room, left);
          const newPaymentRefunded = addAmounts(payment.refundedAmount, take / 100);
          await tx.payment.update({
            where: { id: payment.id },
            data: {
              refundedAmount: newPaymentRefunded,
              refundedAt: new Date(),
              status: isAtLeast(newPaymentRefunded, payment.amount)
                ? 'refunded'
                : 'partially_refunded',
            },
          });
          refundedPaymentId ??= payment.id;
          left -= take;
        }
      }
      // Dinero devuelto en efectivo: sale del cajón de hoy (no con la caja cerrada).
      if (refundMethod === 'cash') {
        await assertCashDayOpen(tx, {
          tenantId: args.tenantId,
          facilityId: await invoiceFacilityId(tx, args.invoiceId),
          at: [new Date()],
          what: 'una devolución en efectivo',
        });
      }
      // Constancia de cada devolución: cuánto, cómo y quién.
      await tx.invoiceRefund.create({
        data: {
          tenantId: args.tenantId,
          invoiceId: args.invoiceId,
          paymentId: refundedPaymentId,
          amount,
          via,
          method: refundMethod,
          reason: args.input.reason?.trim() || null,
          gatewayRefundId,
          excess,
          createdByUserId: args.userId,
        },
      });
      return tx.invoice.update({
        where: { id: args.invoiceId },
        data: excess
          ? { amountPaid: { decrement: amount } }
          : {
              amountRefunded: newRefunded,
              status: fullyRefunded ? 'refunded' : 'partially_refunded',
            },
        include: this.includeRelations(),
      });
    };
    const updated = args.joinTx
      ? await run(args.joinTx.tx)
      : // Incluye la llamada a la pasarela.
        await this.prisma.withTenant(run, args.tenantId, { timeout: 30_000 });

    const announce = async (): Promise<void> => {
      await this.audit.write({
        tenantId: args.tenantId,
        userId: args.userId,
        action: excess ? 'invoice.overpayment_refunded' : 'invoice.refunded',
        entityType: 'Invoice',
        entityId: args.invoiceId,
        changes: {
          amount,
          fully: fullyRefunded,
          reason: args.input.reason ?? null,
          gateway: usedGateway,
          gatewayRefundId,
          method: args.input.method ?? 'original',
          refundMethod,
        },
        ipAddress: args.meta.ipAddress ?? null,
        userAgent: args.meta.userAgent ?? null,
      });
      // Dinero devuelto → rectificativa de abono por lo devuelto (si no, el IVA
      // de lo reembolsado se seguía declarando). Lo cobrado de más nunca se
      // facturó: no lleva abono.
      if (!excess) {
        this.events.emit(DOMAIN_EVENTS.invoice_refunded, {
          tenantId: args.tenantId,
          invoiceId: args.invoiceId,
          amount,
        } satisfies InvoiceRefundedPayload);
      }
    };
    if (args.joinTx) args.joinTx.afterCommit.push(announce);
    else await announce();
    return this.toDto(updated);
  }

  /** Lo cobrado de más que aún se puede devolver, sin pasar del dinero que queda. */
  private async overpaidOf(
    tx: Prisma.TransactionClient,
    invoiceId: string,
    invoice: Parameters<typeof overpaidCents>[0],
  ): Promise<number> {
    // Sin descontar lo saldado con abono es el máximo posible: si es cero, no
    // hace falta mirar los cobros.
    if (!(overpaidCents(invoice) > 0)) return 0;
    const payments = await tx.payment.findMany({
      where: { invoiceId, status: { in: ['succeeded', 'partially_refunded'] } },
      select: { amount: true, refundedAmount: true, methodType: true },
    });
    let held = 0;
    let compensated = 0;
    for (const p of payments) {
      if (p.methodType === 'credit_note') compensated += toCents(p.amount);
      else if (!(NON_CASH_PAYMENT_METHODS as readonly string[]).includes(p.methodType)) {
        held += toCents(p.amount) - toCents(p.refundedAmount);
      }
    }
    return Math.min(held, overpaidCents({ ...invoice, compensated: compensated / 100 }));
  }

  private async excessRefundedCents(
    tx: Prisma.TransactionClient,
    invoiceId: string,
  ): Promise<number> {
    const sum = await tx.invoiceRefund.aggregate({
      where: { invoiceId, excess: true },
      _sum: { amount: true },
    });
    return toCents(sum._sum.amount ?? 0);
  }

  /** Disputa ganada en la pasarela: el cobro revertido vuelve a contar. */
  @OnEvent(DOMAIN_EVENTS.payment_dispute_won, { async: true, promisify: true })
  async onPaymentDisputeWon(p: PaymentDisputeWonPayload): Promise<void> {
    try {
      await this.restorePayment({
        tenantId: p.tenantId,
        userId: null,
        invoiceId: p.invoiceId,
        paymentId: p.paymentId,
        reason: 'Disputa ganada en la pasarela',
        meta: {},
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[invoices] disputa ganada sin aplicar en ${p.invoiceId}: ${reason}`);
      // El dinero volvió al negocio: si no puede volver a contar (la factura se
      // pagó de otra forma o se anuló), alguien tiene que decidir qué hacer.
      await this.events
        .emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId: p.tenantId,
          type: 'payment.dispute_won_unapplied',
          title: 'Disputa ganada sin aplicar',
          body: `La pasarela ha devuelto ${formatEur(p.amount)} de una disputa ganada, pero el cobro no puede volver a contar en la factura: ${reason.slice(0, 300)} Si el inquilino ya la pagó de otra forma, devuélvele la diferencia.`,
          link: `/invoices/${p.invoiceId}`,
          invoiceId: p.invoiceId,
        } satisfies StaffNoticePayload)
        .catch(() => undefined);
    }
  }

  @OnEvent(DOMAIN_EVENTS.invoice_refunded, { async: true, promisify: true })
  async onInvoiceRefunded(p: InvoiceRefundedPayload): Promise<void> {
    try {
      await this.issueRefundCreditNote(p.tenantId, p.invoiceId, p.amount);
    } catch (err) {
      // El mensaje de una excepción de Nest va en su respuesta (no en `message`).
      const res =
        err instanceof HttpException
          ? (err.getResponse() as { message?: string | string[] } | string)
          : null;
      const resMsg = typeof res === 'string' ? res : res?.message;
      const reason =
        (Array.isArray(resMsg) ? resMsg.join(', ') : resMsg) ||
        (err instanceof Error ? err.message : String(err));
      this.logger.error(`[invoices] abono por reembolso de ${p.invoiceId} sin emitir: ${reason}`);
      // El dinero ya se devolvió: sin la rectificativa los libros no cuadran.
      // Se avisa al equipo para que la emita (o lo resuelva) desde la factura.
      await this.events
        .emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId: p.tenantId,
          type: 'invoice.refund_credit_note_failed',
          title: 'Falta la rectificativa de un reembolso',
          body: `Se devolvieron ${p.amount.toFixed(2)} € de una factura pero no se pudo emitir su rectificativa de abono: ${reason.slice(0, 300)}. Revísala en la factura.`,
          link: `/invoices/${p.invoiceId}`,
          invoiceId: p.invoiceId,
        } satisfies StaffNoticePayload)
        .catch(() => undefined);
    }
  }

  /**
   * Rectificativa de abono (por diferencias) por un importe devuelto,
   * repartido por tipo de IVA en proporción a la factura. Se emite y queda
   * compensada (el dinero ya se devolvió por el reembolso).
   */
  async issueRefundCreditNote(tenantId: string, invoiceId: string, amount: number): Promise<void> {
    const original = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: { id: invoiceId, deletedAt: null },
          include: { items: true },
        }),
      tenantId,
    );
    if (!original || original.kind !== 'invoice') return;
    if (original.invoiceType !== 'F1' && original.invoiceType !== 'F2') return;
    const totalCents = toCents(original.total);
    // Abono necesario = lo devuelto en total − lo que ya cubren los abonos
    // emitidos que no compensaron un pendiente (p. ej. el abono de la baja de
    // un prepago emitido antes del reembolso): sin esto, reembolsar después de
    // un abono manual generaba un segundo abono por el mismo dinero.
    const [credits, compensations] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.invoice.findMany({
            where: {
              rectifiesInvoiceId: invoiceId,
              correctionMethod: 'by_differences',
              sequenceNumber: { gt: 0 },
              deletedAt: null,
            },
            select: { total: true },
          }),
          tx.payment.findMany({
            where: { invoiceId, methodType: 'credit_note', status: 'succeeded' },
            select: { amount: true },
          }),
        ]),
      tenantId,
    );
    const creditedCents = credits.reduce((sum, c) => sum - Math.min(0, toCents(c.total)), 0);
    const compensatedCents = compensations.reduce((sum, c) => sum + toCents(c.amount), 0);
    const coveredCents = Math.max(0, creditedCents - compensatedCents);
    const refundCents = Math.min(toCents(original.amountRefunded), totalCents) - coveredCents;
    if (refundCents <= 0 || totalCents <= 0) return;
    void amount; // el importe del aviso solo informa: se recalcula sobre lo acumulado

    // Bruto por tipo de IVA y parte proporcional del reembolso.
    // Agrupado por tipo y por tipo fiscal (una línea exenta y otra no sujeta,
    // ambas al 0 %, se abonan por separado).
    const grossByRate = new Map<string, number>();
    for (const it of original.items) {
      const key = `${Number(it.taxRate)}|${it.taxCategory}`;
      grossByRate.set(key, (grossByRate.get(key) ?? 0) + toCents(it.total));
    }
    const rates = [...grossByRate.entries()]
      .filter(([, g]) => g > 0)
      .map(([key, gross]) => {
        const [rate, category] = key.split('|') as [string, InvoiceTaxCategory];
        return [Number(rate), gross, category] as const;
      })
      .sort(([a], [b]) => b - a);
    let assigned = 0;
    const items = rates.map(([rate, gross, category], idx) => {
      const share =
        idx === rates.length - 1
          ? refundCents - assigned
          : Math.round((refundCents * gross) / totalCents);
      assigned += share;
      // Base tal que base + cuota (redondeada por línea) = lo devuelto; si ese
      // total no existe (con IVA incluido hay importes que el redondeo salta:
      // 24,00 € → 23,99 o 24,01), la que se queda justo por debajo, y el céntimo
      // que falta se pone en la cuota tras crear el borrador.
      let netCents = Math.round(share / (1 + rate / 100));
      const totalOf = (n: number) => n + Math.round((n * rate) / 100);
      netCents += share - totalOf(netCents);
      while (netCents > 0 && totalOf(netCents) > share) netCents -= 1;
      return {
        description: `Abono por reembolso de la factura ${original.invoiceNumber}`,
        quantity: 1,
        unitPrice: -netCents / 100,
        taxRate: rate,
        taxCategory: category,
      };
    });

    // Un abono de un reembolso anterior que no se llegó a emitir se sustituye
    // por este (que ya cubre todo lo devuelto): si no, contaría dos veces en el
    // límite de lo que se puede abonar.
    await this.prisma.withTenant(
      (tx) =>
        tx.invoice.updateMany({
          where: {
            rectifiesInvoiceId: invoiceId,
            status: 'draft',
            rectificationReason: REFUND_CREDIT_REASON,
            deletedAt: null,
          },
          data: { status: 'cancelled' },
        }),
      tenantId,
    );
    const draft = await this.rectify({
      originalInvoiceId: original.id,
      tenantId,
      userId: null,
      input: {
        rectificationType: original.invoiceType === 'F2' ? 'R5' : 'R4',
        reason: REFUND_CREDIT_REASON,
        correctionMethod: 'by_differences',
        items,
      },
      meta: {},
      allowRectifiedOriginal: true,
    });
    // El abono es exactamente lo devuelto (el céntimo del redondeo va a la cuota).
    await this.prisma.withTenant(async (tx) => {
      const d = await tx.invoice.findUniqueOrThrow({
        where: { id: draft.id },
        select: {
          total: true,
          taxAmount: true,
          items: { select: { id: true, total: true, taxAmount: true, taxRate: true } },
        },
      });
      const diff = -refundCents - toCents(d.total);
      const item = d.items.find((it) => Number(it.taxRate) > 0);
      if (diff === 0 || !item || Math.abs(diff) > d.items.length) return;
      await tx.invoiceItem.update({
        where: { id: item.id },
        data: {
          taxAmount: (toCents(item.taxAmount) + diff) / 100,
          total: (toCents(item.total) + diff) / 100,
        },
      });
      await tx.invoice.update({
        where: { id: draft.id },
        data: {
          taxAmount: (toCents(d.taxAmount) + diff) / 100,
          total: (toCents(d.total) + diff) / 100,
        },
      });
    }, tenantId);
    await this.issue({ tenantId, userId: null, invoiceId: draft.id, meta: {} });
    // Compensada: el dinero ya se devolvió.
    await this.prisma.withTenant(async (tx) => {
      const r = await tx.invoice.findUniqueOrThrow({
        where: { id: draft.id },
        select: { total: true },
      });
      await tx.invoice.updateMany({
        where: { id: draft.id, status: 'issued' },
        data: { status: 'paid', amountPaid: r.total, paidAt: new Date(), dueDate: null },
      });
    }, tenantId);
  }

  /**
   * Emite una factura rectificativa (R1-R5) que rectifica una factura
   * original ya emitida. Metodo soportado: `by_differences` (los items
   * representan la diferencia respecto a la original; pueden ser
   * negativos). La rectificativa se crea en estado `draft` — el usuario
   * debera emitirla explicitamente para que se asigne numero, hash y se
   * envie a AEAT.
   *
   * Restricciones AEAT (RD 1619/2012 art. 13):
   *   - La factura original debe estar emitida (no draft ni cancelled).
   *   - No se permite rectificar una rectificativa (MVP).
   *   - Se hereda customerId + seriesId del original.
   */
  async rectify(args: {
    originalInvoiceId: string;
    tenantId: string;
    facilityScope?: string[] | null;
    userId: string | null;
    input: Omit<RectifyInvoiceInput, 'items'> & { items: RectifyLine[] };
    meta: RequestMeta;
    /** Uso interno de la anulación: la original ya está reservada como `rectified`. */
    allowRectifiedOriginal?: boolean;
    /**
     * Uso interno: borrador de sustitutiva de una factura cobrada. El límite se
     * vuelve a comprobar al emitirla, con el cobro ya traspasado (`beforeIssue`).
     */
    allowPaidOriginal?: boolean;
  }): Promise<InvoiceDto> {
    const original = await this.findOrThrow(
      args.tenantId,
      args.originalInvoiceId,
      args.facilityScope,
    );

    if (original.kind === 'legacy_balance') {
      throw new BadRequestException({
        code: 'invoice_not_rectifiable',
        message:
          'Un saldo del sistema anterior no es una factura nuestra: rectifícala en el sistema anterior o anula el saldo',
      });
    }
    if (original.kind === 'deposit_receipt') {
      throw new BadRequestException({
        code: 'invoice_not_rectifiable',
        message: 'Un justificante de fianza no es una factura: no se rectifica',
      });
    }
    if (original.status === 'draft' || original.status === 'cancelled') {
      throw new BadRequestException({
        code: 'invoice_not_rectifiable',
        message: 'Solo se pueden rectificar facturas emitidas',
      });
    }
    if (original.status === 'rectified' && !args.allowRectifiedOriginal) {
      throw new BadRequestException({
        code: 'invoice_not_rectifiable',
        message: 'La factura ya está anulada con una rectificativa por el total',
      });
    }
    // Solo se permite rectificar facturas no-rectificativas. F1 y F2
    // son rectificables; las R1-R5 no se vuelven a rectificar (MVP).
    if (original.invoiceType !== 'F1' && original.invoiceType !== 'F2') {
      throw new BadRequestException({
        code: 'invoice_not_rectifiable',
        message: 'No se puede rectificar una factura rectificativa',
      });
    }

    const correctionMethod: CorrectionMethodValue = args.input.correctionMethod ?? 'by_differences';
    const { subtotal, taxAmount, total } = this.computeTotalsRectify(args.input.items);
    const placeholderNumber = draftPlaceholderNumber();

    const created = await this.prisma.withTenant(async (tx) => {
      await this.assertRectificationLimits(tx, {
        originalId: original.id,
        selfId: null,
        total,
        method: correctionMethod,
        ...(args.allowPaidOriginal ? { allowPaidOriginal: true } : {}),
      });
      if (args.input.issueDate) await this.assertNotFuture(tx, new Date(args.input.issueDate));
      // Serie propia de rectificativas (RD 1619/2012, art. 6).
      // (Del mismo emisor que la original: un propietario rectifica en la suya.)
      const rectSeries = await this.series.rectificationSeries(tx, args.tenantId, original.ownerId);
      return tx.invoice.create({
        data: {
          tenantId: args.tenantId,
          ...(original.ownerId ? { ownerId: original.ownerId } : {}),
          ...(original.customerId ? { customerId: original.customerId } : {}),
          ...(original.contractId ? { contractId: original.contractId } : {}),
          // Sin contrato, en el local de la original (el suyo o el de su venta).
          ...(!original.contractId && invoiceFacilityOf(original)
            ? { facilityId: invoiceFacilityOf(original) }
            : {}),
          seriesId: rectSeries.id,
          sequenceNumber: 0,
          invoiceNumber: placeholderNumber,
          status: 'draft',
          invoiceType: args.input.rectificationType as InvoiceType,
          rectifiesInvoiceId: original.id,
          rectificationReason: args.input.reason.trim(),
          correctionMethod,
          verifactuMode: original.verifactuMode,
          ...(args.input.issueDate ? { issueDate: new Date(args.input.issueDate) } : {}),
          subtotal,
          taxAmount,
          total,
          items: {
            create: args.input.items.map((item, idx) =>
              this.toRectifyItemCreateData(item, args.tenantId, idx),
            ),
          },
        },
        include: this.includeRelations(),
      });
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'invoice.rectified',
      entityType: 'Invoice',
      entityId: created.id,
      changes: {
        originalInvoiceId: original.id,
        originalInvoiceNumber: original.invoiceNumber,
        rectificationType: args.input.rectificationType,
        correctionMethod,
        reason: args.input.reason.trim(),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    // Notificar a automations. La rectificativa esta en draft, pero el
    // evento permite (p.ej.) avisar al cliente o crear tareas internas.
    const payload: DomainEventPayload = {
      tenantId: args.tenantId,
      entityType: 'invoice',
      entityId: created.id,
      customerId: original.customerId,
      recipientEmail: null,
      scope: {
        invoice: {
          rectificationType: args.input.rectificationType,
          reason: args.input.reason.trim(),
          total: total.toFixed(2),
          original: {
            id: original.id,
            number: original.invoiceNumber,
          },
        },
      },
    };
    this.events.emit(DOMAIN_EVENTS.invoice_rectified, payload);

    return this.toDto(created);
  }

  /**
   * Compensa el pendiente de una factura con un abono: registra un pago de
   * compensación (`credit_note`, no es dinero cobrado) por lo que quede
   * pendiente, como mucho el abono. Con la fila bloqueada.
   */
  private async compensateWithCredit(
    tx: Prisma.TransactionClient,
    args: { tenantId: string; originalId: string; creditCents: number; creditNumber: string },
  ): Promise<{
    id: string;
    invoiceNumber: string;
    customerId: string | null;
    total: number;
    fullyPaid: boolean;
  } | null> {
    await lockInvoiceRow(tx, args.originalId);
    const orig = await tx.invoice.findUniqueOrThrow({
      where: { id: args.originalId },
      select: {
        status: true,
        total: true,
        amountPaid: true,
        customerId: true,
        invoiceNumber: true,
      },
    });
    if (orig.status !== 'issued' && orig.status !== 'overdue') return null;
    const pendingCents = toCents(orig.total) - toCents(orig.amountPaid);
    const comp = Math.min(pendingCents, args.creditCents);
    if (comp <= 0) return null;
    const now = new Date();
    await tx.payment.create({
      data: {
        tenantId: args.tenantId,
        invoiceId: args.originalId,
        customerId: orig.customerId,
        amount: comp / 100,
        methodType: 'credit_note',
        gateway: 'manual',
        status: 'succeeded',
        paidAt: now,
        notes: `Compensación con la rectificativa ${args.creditNumber}`,
      },
    });
    const newPaidCents = toCents(orig.amountPaid) + comp;
    const fullyPaid = newPaidCents >= toCents(orig.total);
    await tx.invoice.update({
      where: { id: args.originalId },
      data: {
        amountPaid: newPaidCents / 100,
        ...(fullyPaid ? { status: 'paid', paidAt: now } : {}),
      },
    });
    return {
      id: args.originalId,
      invoiceNumber: orig.invoiceNumber,
      customerId: orig.customerId,
      total: Number(orig.total),
      fullyPaid,
    };
  }

  /**
   * Límites de las rectificativas de una factura (con la original bloqueada):
   * - por sustitución: solo una, y solo si la original no tiene cobros (la
   *   sustitutiva pasa a ser la que se cobra);
   * - por diferencias: los abonos no pueden dejar la factura en negativo
   *   (original + Σ diferencias ≥ 0).
   */
  private async assertRectificationLimits(
    tx: Prisma.TransactionClient,
    args: {
      originalId: string;
      selfId: string | null;
      total: number;
      method: CorrectionMethodValue;
      allowPaidOriginal?: boolean;
    },
  ): Promise<void> {
    await lockInvoiceRow(tx, args.originalId);
    const original = await tx.invoice.findUniqueOrThrow({
      where: { id: args.originalId },
      select: { total: true, amountPaid: true, withholdingAmount: true },
    });
    const others = await tx.invoice.findMany({
      where: {
        rectifiesInvoiceId: args.originalId,
        status: { not: 'cancelled' },
        deletedAt: null,
        ...(args.selfId ? { id: { not: args.selfId } } : {}),
      },
      select: { total: true, correctionMethod: true },
    });
    if (args.method === 'by_substitution') {
      // La retención de IRPF no es un cobro: con ella también se puede sustituir.
      if (
        !args.allowPaidOriginal &&
        toCents(original.amountPaid) - toCents(original.withholdingAmount) > 0
      ) {
        throw new BadRequestException({
          code: 'substitution_original_paid',
          message:
            'La factura tiene cobros: corrígela con una rectificativa por diferencias, no por sustitución',
        });
      }
      if (others.length > 0) {
        throw new ConflictException({
          code: 'rectification_already_exists',
          message: 'La factura ya tiene rectificativas: no se puede sustituir',
        });
      }
      return;
    }
    if (others.some((o) => o.correctionMethod === 'by_substitution')) {
      throw new ConflictException({
        code: 'invoice_substituted',
        message: 'La factura ya está sustituida: rectifica la sustitutiva',
      });
    }
    const netCents =
      toCents(original.total) +
      others.reduce((sum, o) => sum + toCents(o.total), 0) +
      toCents(args.total);
    if (netCents < 0) {
      throw new BadRequestException({
        code: 'rectification_exceeds_original',
        message: 'Los abonos no pueden superar el total de la factura',
      });
    }
  }

  /** Persiste la URL del PDF tras generarlo. */
  async attachPdf(args: { tenantId: string; invoiceId: string; pdfUrl: string }): Promise<void> {
    await this.prisma.withTenant(
      (tx) =>
        tx.invoice.update({
          where: { id: args.invoiceId },
          data: { pdfUrl: args.pdfUrl },
        }),
      args.tenantId,
    );
  }

  private async findOrThrow(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<InvoiceWithRelations> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({
          where: { id, deletedAt: null },
          include: this.includeRelations(),
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'invoice_not_found',
        message: 'Factura no encontrada',
      });
    }
    // Alcance por local: un usuario restringido no puede ver ni mutar por id una
    // factura de un local fuera de su scope (la del contrato, la suya o la de su
    // venta). Las de toda la empresa, sin local, se permiten.
    const facilityId = invoiceFacilityOf(row);
    if (facilityId) assertFacilityAllowed(facilityScope, facilityId);
    return row;
  }

  private assertTransition(from: InvoiceStatusValue, to: InvoiceStatusValue): void {
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new BadRequestException({
        code: 'invalid_invoice_transition',
        message: `Transicion invalida: ${from} -> ${to}`,
      });
    }
  }

  private includeRelations() {
    return {
      items: { orderBy: { position: 'asc' as const } },
      owner: { select: { legalName: true } },
      customer: {
        select: {
          firstName: true,
          lastName: true,
          companyName: true,
          customerType: true,
          email: true,
          billingEmail: true,
        },
      },
      contract: {
        select: {
          contractNumber: true,
          offlinePaymentMethod: true,
          unit: {
            select: { id: true, code: true, facility: { select: { id: true, name: true } } },
          },
        },
      },
      series: { select: { code: true } },
      rectifiesInvoice: { select: { id: true, invoiceNumber: true, issueDate: true } },
      // Solo las compensaciones con un abono: lo saldado sin cobrar.
      payments: {
        where: { methodType: 'credit_note' as const, status: 'succeeded' as const },
        select: { amount: true },
      },
      rectifiedBy: {
        where: { deletedAt: null },
        select: { id: true, invoiceNumber: true, status: true, total: true },
        orderBy: { createdAt: 'asc' },
      },
      lateFeeInvoice: { select: { id: true } },
      facility: { select: { id: true, name: true } },
      productSale: { select: { facility: { select: { id: true, name: true } } } },
      bundledReceipts: {
        where: { deletedAt: null, status: { not: 'cancelled' as const } },
        select: { id: true, invoiceNumber: true, total: true, amountPaid: true, status: true },
        orderBy: { createdAt: 'asc' as const },
        take: 1,
      },
    } as const;
  }

  private computeTotals(items: CreateInvoiceItemInput[]): {
    subtotal: number;
    taxAmount: number;
    total: number;
  } {
    // Redondeo POR LÍNEA (el mismo criterio que `toItemCreateData`): la
    // cabecera debe ser la suma EXACTA de las líneas ya redondeadas, o con
    // varias líneas los totales de la factura difieren céntimos de la suma de
    // sus items (y AEAT/Veri*Factu exige que cuadren). total = Σ totales de
    // línea; cuota = Σ cuotas de línea; base = total − cuota.
    let taxCents = 0;
    let totalCents = 0;
    for (const it of items) {
      const line = lineCents(it.quantity, it.unitPrice, it.taxRate);
      taxCents += line.taxCents;
      totalCents += line.totalCents;
    }
    assertTotalInRange(totalCents);
    return {
      subtotal: (totalCents - taxCents) / 100,
      taxAmount: taxCents / 100,
      total: totalCents / 100,
    };
  }

  private toItemCreateData(
    item: CreateInvoiceItemInput,
    tenantId: string,
    position: number,
  ): Prisma.InvoiceItemUncheckedCreateWithoutInvoiceInput {
    const line = lineCents(item.quantity, item.unitPrice, item.taxRate);
    return {
      tenantId,
      description: item.description,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      taxRate: item.taxRate,
      taxCategory: lineTaxCategory(item.taxRate, item.taxCategory),
      taxAmount: line.taxCents / 100,
      total: line.totalCents / 100,
      ...(item.relatedContractId ? { relatedContractId: item.relatedContractId } : {}),
      ...(item.relatedUnitId ? { relatedUnitId: item.relatedUnitId } : {}),
      ...(item.periodStart ? { periodStart: new Date(item.periodStart) } : {}),
      ...(item.periodEnd ? { periodEnd: new Date(item.periodEnd) } : {}),
      position,
    };
  }

  /**
   * Variante de `computeTotals` para rectificativas: el `unitPrice` puede
   * ser negativo (la rectificativa "por diferencias" puede reducir
   * importes). El total resultante puede tambien ser negativo.
   */
  private computeTotalsRectify(items: RectifyLine[]): {
    subtotal: number;
    taxAmount: number;
    total: number;
  } {
    // Redondeo POR LÍNEA (el mismo criterio que `toItemCreateData`): la
    // cabecera debe ser la suma EXACTA de las líneas ya redondeadas, o con
    // varias líneas los totales de la factura difieren céntimos de la suma de
    // sus items (y AEAT/Veri*Factu exige que cuadren). total = Σ totales de
    // línea; cuota = Σ cuotas de línea; base = total − cuota.
    let taxCents = 0;
    let totalCents = 0;
    for (const it of items) {
      const line = it.exact ?? lineCents(it.quantity, it.unitPrice, it.taxRate);
      taxCents += line.taxCents;
      totalCents += line.totalCents;
    }
    assertTotalInRange(totalCents);
    return {
      subtotal: (totalCents - taxCents) / 100,
      taxAmount: taxCents / 100,
      total: totalCents / 100,
    };
  }

  private toRectifyItemCreateData(
    item: RectifyLine,
    tenantId: string,
    position: number,
  ): Prisma.InvoiceItemUncheckedCreateWithoutInvoiceInput {
    const line = item.exact ?? lineCents(item.quantity, item.unitPrice, item.taxRate);
    return {
      tenantId,
      description: item.description,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      taxRate: item.taxRate,
      taxCategory: lineTaxCategory(item.taxRate, item.taxCategory),
      taxAmount: line.taxCents / 100,
      total: line.totalCents / 100,
      ...(item.relatedContractId ? { relatedContractId: item.relatedContractId } : {}),
      ...(item.relatedUnitId ? { relatedUnitId: item.relatedUnitId } : {}),
      ...(item.periodStart ? { periodStart: new Date(item.periodStart) } : {}),
      ...(item.periodEnd ? { periodEnd: new Date(item.periodEnd) } : {}),
      position,
    };
  }

  /** Vencimiento: los días de plazo del negocio desde la emisión (15 por defecto). */
  private computeDefaultDueDate(issueDate: Date, days = 15): Date {
    const due = new Date(issueDate);
    // UTC como el resto de fechas de facturación (setDate usa la TZ local del
    // servidor y podía mover el vencimiento un día según la hora de emisión).
    due.setUTCDate(due.getUTCDate() + days);
    return due;
  }

  /**
   * Una factura sin NIF, razón social y domicilio del emisor no es válida
   * (RD 1619/2012, art. 6). Del negocio, o del propietario que la emite.
   */
  /**
   * Lo que hace falta para emitir: datos fiscales del emisor y, con envío real
   * a la AEAT, NIF válido, destinatario identificable y certificado vigente.
   * Lo usan `issue` y la comprobación previa al cobro de un borrador que se
   * emite al pagarse (`assertCanIssue`).
   */
  private async assertIssuerReady(
    tx: Prisma.TransactionClient,
    existing: { ownerId: string | null; invoiceType: string; customerId: string | null },
    tenant: {
      taxId: string | null;
      billingLegalName: string | null;
      billingAddress: string | null;
      billingPostalCode: string | null;
      billingCity: string | null;
      verifactuEnabled: boolean;
    },
  ): Promise<{ emitterTaxId: string }> {
    const verifactuOn = tenant.verifactuEnabled;
    const owner = existing.ownerId
      ? await tx.owner.findUnique({
          where: { id: existing.ownerId },
          select: { taxId: true, legalName: true },
        })
      : null;
    const issuerTaxId = owner ? owner.taxId : tenant.taxId;
    const emitterTaxId = issuerTaxId ? normalizeTaxId(issuerTaxId) : '';
    // Sin NIF, razón social y domicilio la factura no es válida (RD 1619/2012).
    await this.assertIssuerFiscalData(tx, existing.ownerId, tenant);
    if (verifactuOn && this.verifactu.realMode) {
      // Envío real a la AEAT: sin NIF válido del emisor el registro se
      // rechazaría (antes la huella llevaba «PENDIENTE»).
      if (!emitterTaxId || !isValidSpanishTaxId(emitterTaxId)) {
        throw new BadRequestException(
          owner
            ? {
                code: 'owner_tax_id_required',
                message: `El NIF del propietario ${owner.legalName} no es válido. Corrígelo en Propietarios antes de emitir sus facturas.`,
              }
            : {
                code: 'tenant_tax_id_required',
                message:
                  'Pon el NIF de tu empresa en Ajustes → Suscripción (datos fiscales) antes de emitir facturas',
              },
        );
      }
      await this.assertRecipientIdentifiable(tx, existing);
      // Sin un certificado vigente la factura se emitiría y se quedaría sin
      // registrar en la AEAT (el registro debe hacerse al emitir).
      const cert = await tx.tenantAeatCredential.findFirst({
        where: {
          revokedAt: null,
          certValidTo: { gt: new Date() },
          // El del tenant o, si la emite un propietario, el suyo.
          OR: [{ ownerId: null }, ...(existing.ownerId ? [{ ownerId: existing.ownerId }] : [])],
        },
        select: { id: true },
      });
      if (!cert) {
        throw new BadRequestException({
          code: 'aeat_certificate_required',
          message:
            'Sube un certificado digital vigente en Ajustes → Facturación → Veri*Factu antes de emitir facturas',
        });
      }
    }
    return { emitterTaxId };
  }

  private async assertIssuerFiscalData(
    tx: Prisma.TransactionClient,
    ownerId: string | null,
    tenant: {
      taxId: string | null;
      billingLegalName: string | null;
      billingAddress: string | null;
      billingPostalCode: string | null;
      billingCity: string | null;
    },
  ): Promise<void> {
    if (ownerId) {
      const owner = await tx.owner.findUnique({
        where: { id: ownerId },
        select: { legalName: true, taxId: true, address: true, postalCode: true, city: true },
      });
      const missing = owner
        ? tenantFiscalDataMissing({
            taxId: owner.taxId,
            billingLegalName: owner.legalName,
            billingAddress: owner.address,
            billingPostalCode: owner.postalCode,
            billingCity: owner.city,
          })
        : [];
      if (owner && missing.length) {
        throw new BadRequestException({
          code: 'issuer_fiscal_data_required',
          message: `Faltan datos del propietario ${owner.legalName} (${missing.join(', ')}). Complétalos en Propietarios antes de emitir sus facturas.`,
          details: { missing, ownerId },
        });
      }
      return;
    }
    const missing = tenantFiscalDataMissing(tenant);
    if (missing.length) {
      throw new BadRequestException({
        code: 'issuer_fiscal_data_required',
        message: `Antes de emitir facturas, completa los datos de tu empresa (falta: ${missing.join(', ')}) en Configuración → Datos de tu empresa.`,
        details: { missing },
      });
    }
  }

  /**
   * Lo que descuenta la emisión de lo que hay que cobrar: la retención de IRPF
   * y el saldo a favor. Si con lo ya cobrado queda cubierta, pasa a pagada.
   */
  private async applyDiscounts(
    tx: Prisma.TransactionClient,
    tenantId: string,
    issued: InvoiceWithRelations,
  ): Promise<InvoiceWithRelations> {
    const row = await this.applyCreditBalance(
      tx,
      tenantId,
      await this.applyWithholding(tx, tenantId, issued),
    );
    const covered =
      row.status === 'issued' &&
      toCents(issued.amountPaid) > 0 &&
      toCents(row.amountPaid) >= toCents(row.total);
    if (!covered) return row;
    return tx.invoice.update({
      where: { id: row.id },
      data: { status: 'paid', paidAt: new Date() },
      include: this.includeRelations(),
    });
  }

  /** Céntimos que descontará la emisión de un borrador (retención y saldo a favor). */
  private async discountOnIssue(
    tx: Prisma.TransactionClient,
    draft: Invoice & { items: InvoiceItem[] },
  ): Promise<number> {
    if (!draft.contractId || draft.kind !== 'invoice') return 0;
    const contract = await tx.contract.findUnique({
      where: { id: draft.contractId },
      select: { irpfRetentionPct: true, creditBalance: true },
    });
    const withheld = withholdingCentsOf(draft.items, Number(contract?.irpfRetentionPct ?? 0));
    const pending = toCents(draft.total) - toCents(draft.amountPaid) - withheld;
    const credit = Math.max(0, Math.min(toCents(contract?.creditBalance ?? 0), pending));
    return withheld + credit;
  }

  /**
   * Saldo a favor del inquilino (una devolución que se dejó para su próxima
   * factura): al emitir una factura de su contrato, paga lo que alcance. Es una
   * compensación, no dinero cobrado (pago `credit_note`). Si la cubre entera,
   * queda pagada.
   */
  private async applyCreditBalance<
    T extends {
      id: string;
      contractId: string | null;
      customerId: string | null;
      invoiceType: string;
      kind: string;
      total: Prisma.Decimal;
      amountPaid: Prisma.Decimal;
    },
  >(tx: Prisma.TransactionClient, tenantId: string, row: T): Promise<T> {
    if (!row.contractId || row.kind !== 'invoice' || row.invoiceType.startsWith('R')) return row;
    const contract = await tx.contract.findUnique({
      where: { id: row.contractId },
      select: { creditBalance: true },
    });
    const balanceCents = toCents(contract?.creditBalance ?? 0);
    const pendingCents = toCents(row.total) - toCents(row.amountPaid);
    if (balanceCents <= 0 || pendingCents <= 0) return row;
    const use = Math.min(balanceCents, pendingCents) / 100;
    // Condicionado al saldo: dos emisiones a la vez no lo gastan dos veces.
    const taken = await tx.contract.updateMany({
      where: { id: row.contractId, creditBalance: { gte: use } },
      data: { creditBalance: { decrement: use } },
    });
    if (taken.count === 0) return row;
    const now = new Date();
    await tx.payment.create({
      data: {
        tenantId,
        invoiceId: row.id,
        customerId: row.customerId,
        amount: use,
        status: 'succeeded',
        methodType: 'credit_note',
        gateway: 'manual',
        paidAt: now,
        notes: 'Saldo a favor (devolución anterior)',
      },
    });
    const fully = toCents(use) === pendingCents;
    return (await tx.invoice.update({
      where: { id: row.id },
      data: {
        amountPaid: { increment: use },
        ...(fully ? { status: 'paid', paidAt: now } : {}),
      },
      include: this.includeRelations(),
    })) as unknown as T;
  }

  /**
   * Retención de IRPF al emitir: si la factura es de un contrato con retención,
   * se calcula sobre la base de las líneas sujetas o exentas (no sobre la fianza
   * ni el recargo, que no son renta) y se registra como un «pago» no monetario
   * (`withholding`). El total no cambia (es lo que se declara en Veri*Factu);
   * lo pendiente pasa a ser total − retención. Solo facturas completas o
   * simplificadas de contrato; nunca rectificativas ni justificantes de fianza.
   */
  private async applyWithholding<
    T extends {
      id: string;
      contractId: string | null;
      customerId: string | null;
      invoiceType: string;
      kind: string;
      correctionMethod?: string | null;
    },
  >(tx: Prisma.TransactionClient, tenantId: string, row: T): Promise<T> {
    if (!row.contractId || row.kind !== 'invoice') return row;
    // La sustitutiva es la factura que se cobra: lleva su retención como la original.
    const substitute = row.correctionMethod === 'by_substitution';
    if (row.invoiceType !== 'F1' && row.invoiceType !== 'F2' && !substitute) return row;
    const contract = await tx.contract.findUnique({
      where: { id: row.contractId },
      select: { irpfRetentionPct: true },
    });
    const pct = Number(contract?.irpfRetentionPct ?? 0);
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId: row.id },
      select: { total: true, taxAmount: true, taxCategory: true },
    });
    const withholdingCents = withholdingCentsOf(items, pct);
    if (withholdingCents <= 0) return row;
    const amount = withholdingCents / 100;
    await tx.payment.create({
      data: {
        tenantId,
        invoiceId: row.id,
        customerId: row.customerId,
        amount,
        status: 'succeeded',
        methodType: 'withholding',
        gateway: 'manual',
        paidAt: new Date(),
        notes: `Retención de IRPF (${pct} %)`,
      },
    });
    return (await tx.invoice.update({
      where: { id: row.id },
      data: {
        withholdingPct: pct,
        withholdingAmount: amount,
        amountPaid: { increment: amount },
      },
      include: this.includeRelations(),
    })) as unknown as T;
  }

  private toDto(row: InvoiceWithRelations): InvoiceDto {
    // F2 puede no tener customer: el DTO devuelve null para que el front
    // muestre un placeholder "Sin identificar".
    let customerName: string | null = null;
    if (row.customer) {
      customerName =
        row.customer.customerType === 'business'
          ? (row.customer.companyName ?? 'Empresa')
          : [row.customer.firstName, row.customer.lastName].filter(Boolean).join(' ').trim() ||
            'Sin nombre';
    }
    const total = Number(row.total);
    const amountPaid = Number(row.amountPaid);
    const amountRefunded = Number(row.amountRefunded);
    return {
      id: row.id,
      invoiceNumber: row.invoiceNumber,
      seriesId: row.seriesId,
      seriesCode: row.series.code,
      sequenceNumber: row.sequenceNumber,
      customerId: row.customerId,
      customerName,
      customerEmail: row.customer?.billingEmail ?? row.customer?.email ?? null,
      contractId: row.contractId,
      contractNumber: row.contract?.contractNumber ?? null,
      kind: row.kind === 'deposit_receipt' || row.kind === 'legacy_balance' ? row.kind : 'invoice',
      legacy:
        row.kind === 'legacy_balance'
          ? {
              number: row.legacyNumber,
              issueDate: row.legacyIssueDate
                ? row.legacyIssueDate.toISOString().slice(0, 10)
                : null,
              source: row.legacySource,
              importId: row.legacyImportId,
            }
          : null,
      dunningPaused: row.dunningPaused,
      bundledWithInvoiceId: row.bundledWithInvoiceId,
      bundledDeposit: row.bundledReceipts?.[0]
        ? {
            id: row.bundledReceipts[0].id,
            invoiceNumber: row.bundledReceipts[0].invoiceNumber,
            total: Number(row.bundledReceipts[0].total),
            amountPending: Math.max(
              0,
              subtractAmounts(row.bundledReceipts[0].total, row.bundledReceipts[0].amountPaid),
            ),
            status: row.bundledReceipts[0].status,
          }
        : null,
      issueOnPayment: row.issueOnPayment,
      unitId: row.contract?.unit?.id ?? null,
      unitCode: row.contract?.unit?.code ?? null,
      facilityId: invoiceFacilityOf(row),
      facilityName:
        row.contract?.unit?.facility?.name ??
        row.facility?.name ??
        row.productSale?.facility?.name ??
        null,
      offlinePaymentMethod:
        (row.contract?.offlinePaymentMethod as InvoiceDto['offlinePaymentMethod']) ?? null,
      status: row.status as InvoiceStatusValue,
      invoiceType: row.invoiceType as InvoiceTypeValue,
      rectifiesInvoiceId: row.rectifiesInvoiceId,
      rectifiesInvoiceNumber: row.rectifiesInvoice?.invoiceNumber ?? null,
      rectifiesInvoiceDate: row.rectifiesInvoice?.issueDate
        ? ymd(row.rectifiesInvoice.issueDate)
        : null,
      rectifiedBy: row.rectifiedBy.map((r) => ({
        id: r.id,
        invoiceNumber: r.status === 'draft' ? null : r.invoiceNumber,
        status: r.status as InvoiceStatusValue,
        total: Number(r.total),
      })),
      lateFeeForInvoiceId: row.lateFeeForInvoiceId,
      lateFeeInvoiceId: row.lateFeeInvoice?.id ?? null,
      rectificationReason: row.rectificationReason,
      correctionMethod: row.correctionMethod as CorrectionMethodValue | null,
      issueDate: row.issueDate ? row.issueDate.toISOString().slice(0, 10) : null,
      dueDate: row.dueDate ? row.dueDate.toISOString().slice(0, 10) : null,
      periodStart: row.periodStart ? row.periodStart.toISOString().slice(0, 10) : null,
      periodEnd: row.periodEnd ? row.periodEnd.toISOString().slice(0, 10) : null,
      subtotal: Number(row.subtotal),
      taxAmount: Number(row.taxAmount),
      total,
      amountPaid,
      amountRefunded,
      // Solo se debe lo que se está cobrando: un borrador, una anulada o una
      // cancelada no tienen nada pendiente (salvo el borrador del primer pago de
      // una reserva online, que se emite al cobrarse).
      amountPending:
        row.status === 'issued' ||
        row.status === 'overdue' ||
        (row.status === 'draft' && row.issueOnPayment)
          ? Math.max(0, Math.round((total - amountPaid) * 100) / 100)
          : 0,
      amountCompensated: row.payments.reduce((sum, p) => sum + toCents(p.amount), 0) / 100,
      amountOverpaid:
        overpaidCents({
          status: row.status,
          total: row.total,
          amountPaid: row.amountPaid,
          amountRefunded: row.amountRefunded,
          withholdingAmount: row.withholdingAmount,
          compensated: row.payments.reduce((sum, p) => sum + toCents(p.amount), 0) / 100,
        }) / 100,
      withholdingPct: Number(row.withholdingPct),
      ownerId: row.ownerId,
      ownerName: row.owner?.legalName ?? null,
      withholdingAmount: Number(row.withholdingAmount),
      amountDue: Math.round((total - Number(row.withholdingAmount)) * 100) / 100,
      currency: row.currency,
      hasPdf: !!row.pdfUrl,
      notes: row.notes,
      internalNotes: row.internalNotes,
      simplifiedJustification: row.simplifiedJustification,
      hash: row.hash,
      previousHash: row.previousHash,
      qrCodeUrl: row.qrCodeUrl,
      verifactuMode: row.verifactuMode,
      aeatSentAt: row.aeatSentAt ? row.aeatSentAt.toISOString() : null,
      aeatStatus: row.aeatStatus,
      aeatCsv: row.aeatCsv,
      aeatMessage: aeatResponseMessage(row.aeatResponse),
      holdedDocumentId: row.holdedDocumentId,
      issuedBy: row.issuedBy === 'holded' ? 'holded' : 'app',
      paidAt: row.paidAt ? row.paidAt.toISOString() : null,
      cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
      voidedAt: row.voidedAt ? row.voidedAt.toISOString() : null,
      voidReason: row.voidReason,
      items: row.items.map((it) => this.toItemDto(it)),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toItemDto(item: InvoiceItem): InvoiceItemDto {
    return {
      id: item.id,
      description: item.description,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      taxRate: Number(item.taxRate),
      taxCategory: item.taxCategory as InvoiceTaxCategory,
      taxAmount: Number(item.taxAmount),
      total: Number(item.total),
      relatedContractId: item.relatedContractId,
      relatedUnitId: item.relatedUnitId,
      periodStart: item.periodStart ? item.periodStart.toISOString().slice(0, 10) : null,
      periodEnd: item.periodEnd ? item.periodEnd.toISOString().slice(0, 10) : null,
      position: item.position,
    };
  }
}

/**
 * Número provisional de un borrador (el definitivo se asigna al emitir). Tiene
 * que ser ÚNICO: `invoices` tiene `@@unique([tenantId, invoiceNumber])`. Antes
 * era `DRAFT-${Date.now()}` → dos borradores del mismo tenant creados en el
 * mismo milisegundo chocaban: 409 engañoso `duplicate_period_invoice` al
 * usuario y, en la facturación recurrente (que trata el P2002 como "periodo ya
 * facturado"), una factura SALTADA en silencio.
 */
export function draftPlaceholderNumber(): string {
  return `DRAFT-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

/**
 * Bloquea la fila de la factura hasta el fin de la transacción: serializa las
 * operaciones que leen y reescriben importes o el estado. `FOR NO KEY UPDATE`
 * (no `FOR UPDATE`): no choca con el bloqueo que toma Postgres al apuntar a
 * esta factura desde otra (`previous_invoice_id` de la cadena Veri*Factu). Con
 * `FOR UPDATE`, emitir una rectificativa mientras se emitía otra factura acababa
 * en interbloqueo.
 */
export async function lockInvoiceRow(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoiceId}::uuid FOR NO KEY UPDATE`;
}

/** `YYYY-MM-DD` de una fecha guardada como día (columnas DATE). */
function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Un total fuera de rango no cabe en la base de datos (y es un error de tecleo). */
function assertTotalInRange(totalCents: number): void {
  if (Math.abs(totalCents) > MAX_INVOICE_TOTAL_CENTS) {
    throw new BadRequestException({
      code: 'amount_too_large',
      message: 'El importe de la factura es demasiado alto: revisa los precios y las cantidades',
    });
  }
}
