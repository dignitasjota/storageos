import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { rentTax } from '@storageos/shared';
import { Queue } from 'bullmq';

import { discardExpiredAdvances } from '../../common/advance-invoices';
import { toCents } from '../../common/money';
import { STARTED_CONTRACT_WHERE } from '../../common/pre-opening';
import { pendingPriceChanges, priceOn } from '../../common/price-changes';
import { isUniqueViolation } from '../../common/prisma-errors';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_BILLING_GENERATE_RECURRING, QUEUE_BILLING } from '../queues/queues.module';
import { ReferralsService } from '../referrals/referrals.service';

import { centsLabel, claimContractCredit } from './contract-credit';
import { InvoiceSeriesService } from './invoice-series.service';
import { InvoicesService } from './invoices.service';

export interface GenerateRecurringJobData {
  tenantId: string;
  /** Periodo a facturar. Default: mes natural anterior al `runAt`. */
  periodStart?: string;
  periodEnd?: string;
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
  ) {}

  /**
   * Encola un job `generate-recurring` por cada tenant activo. Lo llama
   * el cron diario 02:00 UTC (`BillingRecurringCron`).
   */
  async dailyEnqueueAll(): Promise<void> {
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        // Un tenant suspendido sigue facturando a sus inquilinos (no se pierde
        // ningún mes); lo que no se hace es cobrarles ni escribirles.
        status: { in: ['trial', 'active', 'suspended'] },
      },
      select: { id: true, slug: true },
    });
    for (const t of tenants) {
      await this.queue.add(JOB_BILLING_GENERATE_RECURRING, {
        tenantId: t.id,
      } satisfies GenerateRecurringJobData);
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
   * Procesa un job `generate-recurring`: para cada contrato activo del
   * tenant cuyo periodo facturable corresponda al mes en curso y NO
   * tenga ya una invoice emitida para ese periodo, genera una nueva en
   * estado `draft` con una linea por contrato al precio congelado del
   * contrato. Llamado desde `BillingRecurringProcessor`.
   */
  async processGenerateRecurring(data: GenerateRecurringJobData): Promise<{ created: number }> {
    const { tenantId } = data;
    const { periodStart, periodEnd } = this.resolvePeriod(data);

    // Emisión automática (opt-in): si el tenant lo activó, cada factura recurrente
    // se emite tras crearse en vez de quedar en borrador para revisión manual.
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { autoIssueRecurring: true },
    });
    const autoIssue = tenant?.autoIssueRecurring ?? false;

    // Pagos por adelantado que no se llegaron a cobrar: fuera antes de facturar.
    await discardExpiredAdvances(this.admin, tenantId);

    // Contratos activos que NO tengan invoice issued/paid para este periodo.
    const contracts = await this.admin.contract.findMany({
      where: {
        tenantId,
        status: { in: ['active', 'ending'] },
        deletedAt: null,
        customer: { isTest: false },
        // Reservas anticipadas: no se factura hasta que abre el local.
        ...STARTED_CONTRACT_WHERE,
      },
      include: {
        unit: {
          select: {
            id: true,
            facilityId: true,
            unitTypeId: true,
            unitType: { select: { propertyKind: true } },
          },
        },
        insurancePlan: { select: { name: true, taxRate: true } },
      },
    });

    // Cambios de cuota ya decididos (programados o de una subida): la factura
    // del periodo sale con la cuota de ese día aunque el proceso diario que los
    // aplica aún no haya corrido.
    const priceChanges = await pendingPriceChanges(this.admin, tenantId, {
      contractIds: contracts.map((c) => c.id),
    });

    let created = 0;
    for (const c of contracts) {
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
        if (cStart > periodEnd) continue; // cobertura aún vigente / periodo futuro
        cEnd = this.addDays(this.addMonths(cStart, interval), -1);
      } else {
        // Alta a mitad de mes: se factura desde el alta (prorrateado); un
        // contrato que empieza después de este mes no se factura aún. Un
        // contrato migrado empieza a facturar en su `billingStartsOn`.
        const startDate = new Date(c.startDate);
        const billingFrom = c.billingStartsOn ? new Date(c.billingStartsOn) : null;
        const start = billingFrom && billingFrom > startDate ? billingFrom : startDate;
        if (start > periodEnd) continue;
        if (start > cStart) cStart = start;
      }
      // Periodo completo antes de recortar por la baja (para el prorrateo).
      const fullDays =
        interval > 1 ? this.daysBetween(cStart, cEnd) : this.daysBetween(periodStart, periodEnd);
      // Baja: no se factura más allá de la fecha de fin del contrato.
      if (c.endDate) {
        const end = new Date(c.endDate);
        if (end < cStart) continue;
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
      // También cuenta un borrador cancelado: quien lo cancela no quiere que
      // vuelva a aparecer solo la noche siguiente (puede crear otra a mano).
      const already = await this.admin.invoice.findFirst({
        where: {
          tenantId,
          contractId: c.id,
          periodStart: { lte: cEnd },
          periodEnd: { gte: cStart },
          deletedAt: null,
        },
        select: { id: true },
      });
      if (already) continue;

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
        continue;
      }

      // Promoción `free_months`: las primeras N facturas salen con el alquiler
      // a 0 (el seguro/extras se siguen cobrando). Se decrementa al final.
      // (No aplica a prepago: los meses gratis son un concepto mensual.)
      const isFreeMonth = interval === 1 && c.freeMonthsRemaining > 0;
      const rentMonth = cStart.toISOString().slice(0, 7);
      // Alquiler del periodo: prepago = cuota × N meses × (1 − descuento prepago).
      const prepayPct = interval > 1 ? Number(c.prepayDiscountPct) : 0;
      const baseRent = isFreeMonth
        ? 0
        : Math.round(toCents(effectivePrice) * interval * (1 - prepayPct / 100) * factor) / 100;
      // Recompensa por recomendar: se descuenta de la cuota de esta factura.
      const reward = await this.referrals.claimRewardsForInvoice(tenantId, c.customerId, baseRent);
      const rentBeforeCredit = Math.round(toCents(baseRent) - toCents(reward.discount)) / 100;
      // Descuento pendiente del contrato (la señal de la reserva ya cobrada).
      const credit = await claimContractCredit(this.admin, c.id, toCents(rentBeforeCredit));
      const rentUnitPrice = (toCents(rentBeforeCredit) - credit.cents) / 100;
      const insuranceUnitPrice =
        Math.round(toCents(Number(c.insurancePrice ?? 0)) * interval * factor) / 100;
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

      try {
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
        await this.referrals.settleRewards(reward.claims, draft.id);
        // Emisión automática (opt-in): emite el borrador recién creado. Si el
        // issue falla (p. ej. sin serie o Verifactu) NO tumba el lote: la
        // factura queda en draft y se puede emitir a mano.
        if (autoIssue) {
          try {
            await this.invoices.issue({ tenantId, userId: null, invoiceId: draft.id, meta: {} });
          } catch (issueErr) {
            this.logger.warn(
              `auto-issue: no se pudo emitir la factura ${draft.id} (queda en draft): ${
                (issueErr as Error).message
              }`,
            );
          }
        }
        if (isFreeMonth) {
          await this.admin.contract.update({
            where: { id: c.id },
            data: { freeMonthsRemaining: { decrement: 1 } },
          });
        }
        created += 1;
      } catch (err) {
        await this.referrals.settleRewards(reward.claims, null);
        await credit.restore().catch(() => undefined);
        // Índice parcial invoices_recurring_period_unique: otra réplica/run ya
        // creó la factura de este contrato+periodo → no es un error, se salta.
        if (isUniqueViolation(err)) {
          this.logger.warn(`Factura recurrente duplicada evitada (contrato ${c.id})`);
          continue;
        }
        throw err;
      }
    }
    this.logger.log(`Tenant ${tenantId}: ${created} facturas borrador creadas para el periodo`);
    return { created };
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

  /** Suma N meses conservando el día del mes (para los periodos de prepago). */
  private addMonths(d: Date, months: number): Date {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate()));
  }
}
