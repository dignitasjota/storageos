import { InjectQueue } from '@nestjs/bullmq';
import { ConflictException, HttpException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { rentTax } from '@storageos/shared';
import { Queue } from 'bullmq';

import { discardExpiredAdvances } from '../../common/advance-invoices';
import { toCents } from '../../common/money';
import { monthsPeriodEnd } from '../../common/months';
import { pendingPriceChanges, priceOn } from '../../common/price-changes';
import {
  coveringInvoiceWhere,
  findUnbilledPeriods,
  monthName,
  recurringContractWhere,
} from '../../common/recurring-billing';
import { claimAlert } from '../admin/alert-state';
import { DOMAIN_EVENTS, type StaffNoticePayload } from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_BILLING_GENERATE_RECURRING, QUEUE_BILLING } from '../queues/queues.module';
import { ReferralsService } from '../referrals/referrals.service';

import { centsLabel, claimContractCredit, type ClaimedContractCredit } from './contract-credit';
import { InvoiceSeriesService } from './invoice-series.service';
import { InvoicesService } from './invoices.service';

import type { Prisma } from '@storageos/database';

export interface GenerateRecurringJobData {
  tenantId: string;
  /** Periodo a facturar. Default: mes natural anterior al `runAt`. */
  periodStart?: string;
  periodEnd?: string;
}

/** Un contrato que se ha quedado sin su factura, o una factura sin emitir. */
export interface RecurringFailure {
  contractId: string;
  contractNumber: string;
  facilityId: string;
  /** Motivo legible (sin detalles técnicos). */
  reason: string;
}

export interface GenerateRecurringResult {
  created: number;
  /** Contratos que se han quedado sin factura. */
  failed: RecurringFailure[];
  /** Borradores que la emisión automática no ha podido emitir. */
  notIssued: (RecurringFailure & { invoiceId: string })[];
  /** Hay fallos que pueden arreglarse solos: merece la pena reintentar. */
  retry: boolean;
}

interface BillingPeriod {
  periodStart: Date;
  periodEnd: Date;
}

/** El mismo fallo de un contrato se repite cada noche: se avisa cada tres días. */
const FAILURE_NOTICE_MINUTES = 3 * 24 * 60 - 60;
/** Un tramo antiguo sin facturar se avisa una sola vez (sigue en «Hoy»). */
const UNBILLED_NOTICE_MINUTES = 365 * 24 * 60;
/** Contratos que se nombran en un aviso; el resto, «y N más». */
const NOTICE_NAMES = 5;

const CONTRACT_INCLUDE = {
  unit: {
    select: {
      id: true,
      facilityId: true,
      unitTypeId: true,
      unitType: { select: { propertyKind: true } },
    },
  },
  insurancePlan: { select: { name: true, taxRate: true } },
} satisfies Prisma.ContractInclude;

/** Lo que decide la factura: si cambia mientras se prepara, se vuelve a calcular. */
const BILLING_TERMS_SELECT = {
  status: true,
  deletedAt: true,
  startDate: true,
  endDate: true,
  billingStartsOn: true,
  billingIntervalMonths: true,
  prepayDiscountPct: true,
  priceMonthly: true,
  discountAmount: true,
  discountExpiresAt: true,
  unitId: true,
  customerId: true,
  freeMonthsRemaining: true,
  insurancePlanId: true,
  insurancePrice: true,
  insuranceEndsOn: true,
} satisfies Prisma.ContractSelect;

type BillingTerms = Prisma.ContractGetPayload<{ select: typeof BILLING_TERMS_SELECT }>;

function billingTerms(c: BillingTerms): string {
  return JSON.stringify(
    (Object.keys(BILLING_TERMS_SELECT) as (keyof BillingTerms)[]).map((k) => c[k]),
  );
}

/** «C-001 (motivo), C-002 (motivo) y 3 más». */
function summary(rows: { contractNumber: string; reason: string }[]): string {
  const names = rows.slice(0, NOTICE_NAMES).map((r) => `${r.contractNumber} (${r.reason})`);
  const more = rows.length - names.length;
  return `${names.join(', ')}${more > 0 ? ` y ${more} más` : ''}`;
}

class ContractChangedError extends Error {}

/** Solo los errores de negocio traen un mensaje para el usuario. */
function readableReason(err: unknown): string {
  if (err instanceof HttpException) {
    const body = err.getResponse();
    const message = typeof body === 'string' ? body : (body as { message?: unknown }).message;
    if (typeof message === 'string') return message.replace(/\.$/, '');
  }
  return 'error inesperado al prepararla';
}

function isDuplicatePeriod(err: unknown): boolean {
  return (
    err instanceof ConflictException &&
    (err.getResponse() as { code?: string }).code === 'duplicate_period_invoice'
  );
}

/**
 * Logica de facturacion recurrente: encolado + procesamiento de jobs
 * `generate-recurring`. Antes (Fase 4) esta clase tenia los decoradores
 * `@Processor` y `@Cron` integrados. En Sub-bloque 14A.1 se separan a
 * `BillingRecurringProcessor` y `BillingRecurringCron` para poder
 * registrar SOLO el procesador/cron cuando `ENABLE_WORKERS_IN_API=true`
 * (dev/test/worker) y mantener este service registrado SIEMPRE en el
 * API (el `InvoicesController.runRecurring` lo necesita para encolar
 * jobs manuales con `enqueueForTenant`).
 *
 * Decision: en MVP la emision NO es automatica (queda en draft para
 * que el admin revise antes de emitir). Esto evita errores caros con
 * Verifactu (hash inmutable tras issue). En Fase 8+ se anyade un flag
 * `auto_issue` por tenant para automatizar.
 */
@Injectable()
export class BillingJobsService {
  private readonly logger = new Logger(BillingJobsService.name);

  constructor(
    @InjectQueue(QUEUE_BILLING) private readonly queue: Queue,
    private readonly admin: PrismaAdminService,
    private readonly invoices: InvoicesService,
    private readonly series: InvoiceSeriesService,
    private readonly referrals: ReferralsService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Encola un job `generate-recurring` por cada tenant activo. Lo llama
   * el cron diario 02:00 UTC (`BillingRecurringCron`).
   */
  async dailyEnqueueAll(): Promise<void> {
    const { tenantId: _any, ...recurringContracts } = recurringContractWhere('');
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        // Un tenant suspendido sigue facturando a sus inquilinos (no se pierde
        // ningún mes); lo que no se hace es cobrarles ni escribirles.
        status: { in: ['trial', 'active', 'suspended'] },
        // Sin ningún contrato que facturar no hace falta ni el trabajo.
        contracts: { some: recurringContracts },
      },
      select: { id: true, slug: true },
    });
    const day = new Date().toISOString().slice(0, 10);
    for (const t of tenants) {
      await this.queue.add(
        JOB_BILLING_GENERATE_RECURRING,
        { tenantId: t.id } satisfies GenerateRecurringJobData,
        // Dos disparos el mismo día no encolan dos veces al mismo negocio.
        { jobId: `recurring-${t.id}-${day}` },
      );
    }
    this.logger.log(`Encolados ${tenants.length} jobs de facturacion recurrente`);
  }

  /** Punto manual de disparo (endpoint admin). */
  async enqueueForTenant(tenantId: string): Promise<{ jobId: string }> {
    const job = await this.queue.add(JOB_BILLING_GENERATE_RECURRING, {
      tenantId,
    } satisfies GenerateRecurringJobData);
    return { jobId: String(job.id ?? '') };
  }

  /**
   * Procesa un job `generate-recurring`: por cada contrato que factura y no
   * tiene ya una factura del periodo, crea una en borrador con su cuota (y la
   * emite si el negocio lo tiene activado). Cada contrato va por separado: el
   * que falla se anota y los demás se facturan. Repetirlo no duplica nada.
   *
   * `silent`: sin avisos, los fallos se enseñan en pantalla («Cierre del mes»).
   * `willRetry`: aún queda otro intento, así que no se avisa de los contratos
   * sin factura (sí de lo no emitido: su borrador ya existe y no volvería a salir).
   */
  async processGenerateRecurring(
    data: GenerateRecurringJobData,
    opts: { silent?: boolean; willRetry?: boolean } = {},
  ): Promise<GenerateRecurringResult> {
    const { tenantId } = data;
    const period = this.resolvePeriod(data);

    // Emisión automática (opt-in): si el tenant lo activó, cada factura recurrente
    // se emite tras crearse en vez de quedar en borrador para revisión manual.
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { autoIssueRecurring: true },
    });
    const autoIssue = tenant?.autoIssueRecurring ?? false;

    // Pagos por adelantado que no se llegaron a cobrar: fuera antes de facturar.
    await discardExpiredAdvances(this.admin, tenantId);

    const contracts = await this.admin.contract.findMany({
      where: recurringContractWhere(tenantId),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, contractNumber: true, unit: { select: { facilityId: true } } },
    });

    const result: GenerateRecurringResult = { created: 0, failed: [], notIssued: [], retry: false };
    for (const c of contracts) {
      const ref = {
        contractId: c.id,
        contractNumber: c.contractNumber,
        facilityId: c.unit.facilityId,
      };
      let invoiceId: string | null = null;
      try {
        const billed = await this.billContract(tenantId, c.id, period);
        if (billed === 'no_series') {
          result.failed.push({ ...ref, reason: 'falta una serie de facturación por defecto' });
        } else if (billed) {
          invoiceId = billed.invoiceId;
          result.created += 1;
        }
      } catch (err) {
        this.logger.error(
          `Factura recurrente del contrato ${c.id} (tenant ${tenantId}): ${(err as Error).message}`,
        );
        result.failed.push({ ...ref, reason: readableReason(err) });
        result.retry = true;
      }
      // Emisión automática (opt-in): si falla, la factura queda en borrador y
      // se puede emitir a mano.
      if (autoIssue && invoiceId) {
        try {
          await this.invoices.issue({ tenantId, userId: null, invoiceId, meta: {} });
        } catch (err) {
          this.logger.warn(
            `auto-issue: no se pudo emitir la factura ${invoiceId} (queda en draft): ${
              (err as Error).message
            }`,
          );
          result.notIssued.push({ ...ref, invoiceId, reason: readableReason(err) });
        }
      }
    }
    this.logger.log(
      `Tenant ${tenantId}: ${result.created} facturas creadas para el periodo, ${result.failed.length} contratos con error`,
    );
    if (!opts.silent) {
      const month = period.periodStart.toISOString().slice(0, 7);
      await this.notifyNotIssued(tenantId, month, result.notIssued);
      if (!(opts.willRetry && result.retry)) {
        await this.notifyFailed(tenantId, month, result.failed);
      }
      // Solo en la pasada del mes en curso: lo anterior no se factura solo.
      if (!data.periodStart) await this.notifyUnbilled(tenantId);
    }
    return result;
  }

  /**
   * Factura un contrato. `null` si no toca (ya facturado, aún no empieza, se ha
   * dado de baja…). Se lee justo antes de facturar y, si cambia mientras se
   * prepara la factura, se vuelve a calcular.
   */
  private async billContract(
    tenantId: string,
    contractId: string,
    period: BillingPeriod,
  ): Promise<{ invoiceId: string } | 'no_series' | null> {
    try {
      return await this.tryBillContract(tenantId, contractId, period);
    } catch (err) {
      if (!(err instanceof ContractChangedError)) throw err;
      return this.tryBillContract(tenantId, contractId, period);
    }
  }

  private async tryBillContract(
    tenantId: string,
    contractId: string,
    { periodStart, periodEnd }: BillingPeriod,
  ): Promise<{ invoiceId: string } | 'no_series' | null> {
    // Cambios de cuota ya decididos (programados o de una subida): la factura
    // del periodo sale con la cuota de ese día aunque el proceso diario que los
    // aplica aún no haya corrido. Antes que el contrato: si se aplican entre
    // las dos lecturas, la cuota sale bien igualmente.
    const priceChanges = await pendingPriceChanges(this.admin, tenantId, {
      contractIds: [contractId],
    });
    const c = await this.admin.contract.findFirst({
      where: { ...recurringContractWhere(tenantId), tenantId, id: contractId },
      include: CONTRACT_INCLUDE,
    });
    if (!c) return null;

    const interval = c.billingIntervalMonths;
    // Periodo a facturar de ESTE contrato:
    // - mensual (interval=1): el periodo global del run (mes natural en curso).
    // - prepago (interval>1): el SIGUIENTE periodo no cubierto = [fin de la
    //   última factura +1, +N meses−1 día]. Solo se emite cuando ese periodo ya
    //   ha empezado (anchor <= fin del mes en curso); mientras la cobertura del
    //   prepago sigue vigente, el contrato se salta (no se factura de más).
    let cStart = periodStart;
    let cEnd = periodEnd;
    if (interval > 1) {
      // Solo facturas con periodo: una factura sin periodo (producto, ajuste…)
      // va la primera en `periodEnd desc` (nulos primero) y el prepago dejaba
      // de renovarse.
      const last = await this.admin.invoice.findFirst({
        where: {
          tenantId,
          contractId: c.id,
          status: { not: 'cancelled' },
          deletedAt: null,
          kind: 'invoice',
          periodEnd: { not: null },
        },
        orderBy: { periodEnd: 'desc' },
        select: { periodEnd: true },
      });
      // Sin facturas previas: desde el alta, o desde el primer día que factura
      // la app si el contrato viene migrado de otro sistema.
      cStart = last?.periodEnd
        ? this.addDays(new Date(last.periodEnd), 1)
        : new Date(c.billingStartsOn ?? c.startDate);
      if (cStart > periodEnd) return null; // cobertura aún vigente / periodo futuro
      cEnd = monthsPeriodEnd(cStart, interval, c.billingStartsOn ?? c.startDate);
    } else {
      // Alta a mitad de mes: se factura desde el alta (prorrateado); un
      // contrato que empieza después de este mes no se factura aún. Un
      // contrato migrado empieza a facturar en su `billingStartsOn`.
      const startDate = new Date(c.startDate);
      const billingFrom = c.billingStartsOn ? new Date(c.billingStartsOn) : null;
      const start = billingFrom && billingFrom > startDate ? billingFrom : startDate;
      if (start > periodEnd) return null;
      if (start > cStart) cStart = start;
    }
    // Periodo completo antes de recortar por la baja (para el prorrateo).
    const fullDays =
      interval > 1 ? this.daysBetween(cStart, cEnd) : this.daysBetween(periodStart, periodEnd);
    // Baja: no se factura más allá de la fecha de fin del contrato.
    if (c.endDate) {
      const end = new Date(c.endDate);
      if (end < cStart) return null;
      if (end < cEnd) cEnd = end;
    }
    const billedDays = this.daysBetween(cStart, cEnd);
    const factor = billedDays >= fullDays ? 1 : billedDays / fullDays;
    const prorated = factor < 1;

    // Dedup por SOLAPAMIENTO de periodo (no coincidencia exacta): la 1ª factura
    // del move-in cubre [alta, fin de mes natural], que rara vez casa día a día
    // con [día 1, último día] de la recurrente. Con coincidencia exacta el
    // primer mes se facturaba dos veces (solape sin dedup). `[a,b]` solapa con
    // `[start,end]` sii `a <= end && b >= start`.
    const already = await this.admin.invoice.findFirst({
      where: { tenantId, contractId: c.id, ...coveringInvoiceWhere(cStart, cEnd) },
      select: { id: true },
    });
    if (already) return null;

    // Precio congelado del contrato (cuota − descuento): las reglas de precio
    // son para el alta de contratos nuevos y no deben cambiar la cuota de un
    // contrato en vigor (para subirla está la revisión de precios).
    const monthly = priceOn(Number(c.priceMonthly), priceChanges.get(c.id) ?? [], cStart);
    // Un descuento con fecha de fin (retención, promoción con duración) no
    // entra en un periodo que empieza cuando ya ha caducado, aunque el repaso
    // que lo quita del contrato aún no haya pasado esa noche.
    const discountLive = !c.discountExpiresAt || new Date(c.discountExpiresAt) > cStart;
    const effectivePrice = monthly - (discountLive ? Number(c.discountAmount) : 0);

    const series = await this.series.getDefault(tenantId);
    if (!series) {
      this.logger.warn(`Tenant ${tenantId} sin serie por defecto; salto contrato ${c.id}`);
      return 'no_series';
    }

    // Promoción `free_months`: los primeros N meses COMPLETOS salen con el
    // alquiler a 0 (el seguro/extras se siguen cobrando). Unos días sueltos
    // (entrada o baja a mitad de mes) se cobran y no gastan el mes gratis. Se
    // decrementa con la factura. (No aplica a prepago: es un concepto mensual.)
    const isFreeMonth = interval === 1 && !prorated && c.freeMonthsRemaining > 0;
    const rentMonth = cStart.toISOString().slice(0, 7);
    // Alquiler del periodo: prepago = cuota × N meses × (1 − descuento prepago).
    const prepayPct = interval > 1 ? Number(c.prepayDiscountPct) : 0;
    const baseRent = isFreeMonth
      ? 0
      : Math.round(toCents(effectivePrice) * interval * (1 - prepayPct / 100) * factor) / 100;
    const insuranceUnitPrice =
      Math.round(toCents(Number(c.insurancePrice ?? 0)) * interval * factor) / 100;
    let reward: Awaited<ReturnType<ReferralsService['claimRewardsForInvoice']>> | null = null;
    let credit: ClaimedContractCredit | null = null;
    let invoiceId: string;
    try {
      // Recompensa por recomendar: se descuenta de la cuota de esta factura.
      reward = await this.referrals.claimRewardsForInvoice(tenantId, c.customerId, baseRent);
      const rentBeforeCredit = Math.round(toCents(baseRent) - toCents(reward.discount)) / 100;
      // Descuento pendiente del contrato (la señal de la reserva ya cobrada).
      credit = await claimContractCredit(this.admin, c.id, toCents(rentBeforeCredit));
      const rentUnitPrice = (toCents(rentBeforeCredit) - credit.cents) / 100;
      const rentDesc =
        interval > 1
          ? `Alquiler ${c.contractNumber} (${cStart.toISOString().slice(0, 10)}–${cEnd
              .toISOString()
              .slice(0, 10)}, ${interval} meses prepago${prepayPct > 0 ? ` −${prepayPct}%` : ''})`
          : `Alquiler ${c.contractNumber} (${rentMonth}${
              prorated
                ? `, ${cStart.toISOString().slice(0, 10)}–${cEnd.toISOString().slice(0, 10)}`
                : ''
            })${isFreeMonth ? ' — mes gratis (promoción)' : ''}${
              reward.discount > 0
                ? ` — incluye ${reward.discount.toFixed(2).replace('.', ',')} € de descuento por recomendar`
                : ''
            }${credit.cents > 0 ? ` — descontados ${centsLabel(credit.cents)} (${credit.reason ?? 'saldo a favor'})` : ''}`;

      const draft = await this.invoices.create({
        tenantId,
        userId: null, // la crea el sistema (antes el id del inquilino: rompía la auditoría)
        input: {
          invoiceType: 'F1',
          customerId: c.customerId,
          contractId: c.id,
          seriesId: series.id,
          periodStart: cStart.toISOString().slice(0, 10),
          periodEnd: cEnd.toISOString().slice(0, 10),
          // Sin vencimiento: lo pone la emisión con el plazo del negocio (antes
          // vencía a los 15 días del FIN del mes: la de noviembre, el 15 de diciembre).
          items: [
            {
              description: rentDesc,
              quantity: 1,
              unitPrice: rentUnitPrice,
              // Vivienda: alquiler exento de IVA (art. 20.1.23.º LIVA).
              ...rentTax(c.unit.unitType?.propertyKind),
              relatedContractId: c.id,
              relatedUnitId: c.unit.id,
              periodStart: cStart.toISOString().slice(0, 10),
              periodEnd: cEnd.toISOString().slice(0, 10),
            },
            // Línea de seguro/protección si el contrato tiene un plan asignado
            // (prepago = prima × N meses, sin descuento de prepago).
            ...(c.insurancePlanId &&
            c.insurancePrice &&
            Number(c.insurancePrice) > 0 &&
            // Seguro dado de baja por el inquilino: no se factura más allá.
            (!c.insuranceEndsOn || c.insuranceEndsOn >= cStart)
              ? [
                  {
                    description: `Protección de contenido${
                      c.insurancePlan?.name ? ` — ${c.insurancePlan.name}` : ''
                    } (${interval > 1 ? `${interval} meses` : cStart.toISOString().slice(0, 7)})`,
                    quantity: 1,
                    unitPrice: insuranceUnitPrice,
                    taxRate: Number(c.insurancePlan?.taxRate ?? 21),
                    relatedContractId: c.id,
                    periodStart: cStart.toISOString().slice(0, 10),
                    periodEnd: cEnd.toISOString().slice(0, 10),
                  },
                ]
              : []),
          ],
          verifactuMode: 'verifactu',
        },
        meta: {},
        guard: (tx) =>
          this.guardRecurring(tx, contractId, billingTerms(c), {
            from: cStart,
            to: cEnd,
            freeMonth: isFreeMonth,
          }),
        // Si se cancela, el mes gratis y la señal vuelven al contrato.
        ...(isFreeMonth || credit.cents > 0
          ? {
              consumedBenefits: {
                ...(isFreeMonth ? { freeMonth: true } : {}),
                ...(credit.cents > 0
                  ? { creditCents: credit.cents, creditReason: credit.reason }
                  : {}),
              },
            }
          : {}),
      });
      invoiceId = draft.id;
    } catch (err) {
      // Sin factura, la recompensa y el saldo vuelven a quedar disponibles.
      const lost = (what: string) => (e: unknown) =>
        this.logger.error(`${what} sin devolver (contrato ${c.id}): ${(e as Error).message}`);
      if (reward) {
        await this.referrals.settleRewards(reward.claims, null).catch(lost('Recompensa'));
      }
      await credit?.restore().catch(lost('Saldo a favor'));
      // Otra ejecución ha facturado este periodo mientras tanto: no es un error.
      if (isDuplicatePeriod(err)) {
        this.logger.warn(`Factura recurrente duplicada evitada (contrato ${c.id})`);
        return null;
      }
      throw err;
    }
    // La factura ya existe: que falle esta anotación no devuelve la recompensa.
    await this.referrals
      .settleRewards(reward.claims, invoiceId)
      .catch((err: unknown) =>
        this.logger.warn(`Recompensa sin enlazar a ${invoiceId}: ${(err as Error).message}`),
      );
    return { invoiceId };
  }

  /**
   * Dentro de la transacción que crea la factura y con el contrato bloqueado:
   * comprueba que nadie lo ha cambiado ni facturado mientras tanto y gasta el
   * mes gratis (así una caída a medias no lo regala dos veces).
   */
  private async guardRecurring(
    tx: Prisma.TransactionClient,
    contractId: string,
    expected: string,
    range: { from: Date; to: Date; freeMonth: boolean },
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM contracts WHERE id = ${contractId}::uuid FOR NO KEY UPDATE`;
    const current = await tx.contract.findUniqueOrThrow({
      where: { id: contractId },
      select: BILLING_TERMS_SELECT,
    });
    if (billingTerms(current) !== expected) {
      throw new ContractChangedError('El contrato ha cambiado mientras se facturaba');
    }
    const billed = await tx.invoice.findFirst({
      where: { contractId, ...coveringInvoiceWhere(range.from, range.to) },
      select: { id: true },
    });
    if (billed) {
      throw new ConflictException({
        code: 'duplicate_period_invoice',
        message: 'Ya existe una factura para este contrato y periodo',
      });
    }
    if (range.freeMonth) {
      await tx.contract.update({
        where: { id: contractId },
        data: { freeMonthsRemaining: { decrement: 1 } },
      });
    }
  }

  /** Contratos que se han quedado sin factura, un aviso por local. */
  private async notifyFailed(
    tenantId: string,
    month: string,
    failures: RecurringFailure[],
  ): Promise<void> {
    const fresh: RecurringFailure[] = [];
    for (const f of failures) {
      const claimed = await claimAlert(
        this.admin,
        'billing.recurring_failed',
        `${f.contractId}:${month}`,
        FAILURE_NOTICE_MINUTES,
      ).catch(() => true);
      if (claimed) fresh.push(f);
    }
    await this.noticeByFacility(tenantId, fresh, (rows) => ({
      type: 'invoice.recurring_failed',
      title:
        rows.length === 1
          ? `Un contrato se ha quedado sin la factura de ${monthName(month)}`
          : `${rows.length} contratos se han quedado sin la factura de ${monthName(month)}`,
      body: `${summary(rows)}. El resto se ha facturado. Se vuelve a intentar cada noche; cuando lo corrijas, también puedes generarla en «Cierre del mes».`,
      link: `/invoices/month-close?month=${month}`,
    }));
  }

  /** Borradores que la emisión automática no ha podido emitir. */
  private async notifyNotIssued(
    tenantId: string,
    month: string,
    rows: RecurringFailure[],
  ): Promise<void> {
    await this.noticeByFacility(tenantId, rows, (group) => ({
      type: 'invoice.recurring_not_issued',
      title:
        group.length === 1
          ? 'Una factura mensual no se ha podido emitir'
          : `${group.length} facturas mensuales no se han podido emitir`,
      body: `${summary(group)}. Están en borrador: corrige el motivo y emítelas en «Cierre del mes».`,
      link: `/invoices/month-close?month=${month}`,
    }));
  }

  /**
   * Tramos de los últimos meses que se quedaron sin factura. No se generan
   * solos: puede haber un acuerdo con el inquilino, así que lo decide el
   * negocio desde «Cierre del mes».
   */
  private async notifyUnbilled(tenantId: string): Promise<void> {
    try {
      const fresh = [];
      for (const p of await findUnbilledPeriods(this.admin, tenantId, new Date())) {
        const claimed = await claimAlert(
          this.admin,
          'billing.unbilled_period',
          `${p.contractId}:${p.month}`,
          UNBILLED_NOTICE_MINUTES,
        );
        if (claimed) fresh.push({ ...p, reason: monthName(p.month) });
      }
      await this.noticeByFacility(tenantId, fresh, (rows) => ({
        type: 'invoice.unbilled_period',
        title:
          rows.length === 1
            ? 'Hay un periodo anterior sin facturar'
            : `Hay ${rows.length} periodos anteriores sin facturar`,
        body: `${summary(rows)}. Lo de un mes ya pasado no se factura solo: si procede, genera sus facturas en «Cierre del mes».`,
        link: `/invoices/month-close?month=${rows.map((r) => r.month).sort()[0]!}`,
      }));
    } catch (err) {
      this.logger.warn(
        `Periodos sin facturar del tenant ${tenantId} sin revisar: ${(err as Error).message}`,
      );
    }
  }

  /** Un aviso por local, para que cada uno llegue solo a quien lo ve. */
  private async noticeByFacility<T extends { facilityId: string }>(
    tenantId: string,
    rows: T[],
    build: (group: T[]) => Pick<StaffNoticePayload, 'type' | 'title' | 'body' | 'link'>,
  ): Promise<void> {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      groups.set(row.facilityId, [...(groups.get(row.facilityId) ?? []), row]);
    }
    for (const [facilityId, group] of groups) {
      await this.events
        .emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId,
          facilityId,
          ...build(group),
        } satisfies StaffNoticePayload)
        .catch((err: unknown) =>
          this.logger.warn(`Aviso de facturación sin enviar: ${(err as Error).message}`),
        );
    }
  }

  private resolvePeriod(data: GenerateRecurringJobData): {
    periodStart: Date;
    periodEnd: Date;
  } {
    if (data.periodStart && data.periodEnd) {
      return {
        periodStart: new Date(data.periodStart),
        periodEnd: new Date(data.periodEnd),
      };
    }
    // Default: mes en curso del momento de ejecucion.
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
    return { periodStart: start, periodEnd: end };
  }

  /** Días naturales de `[from, to]`, ambos incluidos. */
  private daysBetween(from: Date, to: Date): number {
    return Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
  }

  private addDays(d: Date, days: number): Date {
    const copy = new Date(d);
    copy.setUTCDate(copy.getUTCDate() + days);
    return copy;
  }
}
