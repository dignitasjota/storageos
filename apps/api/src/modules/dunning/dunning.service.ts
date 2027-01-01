import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Prisma, type CustomerType } from '@storageos/database';
import {
  DUNNING_WHATSAPP_DEFAULT_TEXT,
  DUNNING_WHATSAPP_DEFAULT_TEXT_EN,
  DUNNING_WHATSAPP_TEMPLATE_CODE,
  DUNNING_WHATSAPP_TEMPLATE_VARIABLES,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { emailLocale, formatDateLong, formatEur, todayInTimezone } from '../../common/format';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { addAmounts, subtractAmounts } from '../../common/money';
import { invoiceInActivePlan } from '../../common/payment-plan-guard';
import { tenantPortalLoginUrl } from '../../common/portal-url';
import { isUniqueViolation } from '../../common/prisma-errors';
import { hasPaymentInFlight, NO_PAYMENT_IN_FLIGHT } from '../../common/sepa-remittance-guard';
import { afterId, sweep, sweepPages } from '../../common/sweep';
import { tenantHasFeature } from '../../common/tenant-features';
import { OPERATING_TENANT, tenantHold } from '../../common/tenant-suspension';
import { AccessIntegrationsService } from '../access/access-integrations.service';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type DomainEventPayload,
  type InvoiceRemindersEnabledPayload,
} from '../automations/domain-events';
import { InvoicesService } from '../billing/invoices.service';
import { buildReminderSummary } from '../billing/reminder-summary';
import { CollectionsService } from '../collections/collections.service';
import { CommunicationsService } from '../communications/communications.service';
import { renderText, TEMPLATE_VARIABLES_BY_TRIGGER } from '../communications/template-engine';
import { buildWhatsappTemplateParams } from '../communications/whatsapp-template.util';
import { PrismaAdminService } from '../database/prisma-admin.service';
import {
  JOB_DUNNING_EXECUTE_ACTION,
  JOB_DUNNING_PROCESS_INVOICE,
  QUEUE_DUNNING,
} from '../queues/queues.module';
import { WhatsappCampaignSender } from '../whatsapp-business/whatsapp-campaign.sender';

import { dunningCalendar } from './dunning-calendar';

import type { Env } from '../../config/env.schema';

const DAY = 86_400_000;
/** Hasta cuándo se repara una vencida que se quedó sin calendario. */
const MISSING_CALENDAR_WINDOW_DAYS = 30;
/** Acciones por lote al despachar. */
const DISPATCH_BATCH = 200;

/** `code` de una excepción del API (o null). */
function errorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'response' in err) {
    const res = (err as { response?: { code?: unknown } }).response;
    return typeof res?.code === 'string' ? res.code : null;
  }
  return null;
}

export interface ProcessInvoiceJobData {
  tenantId: string;
  invoiceId: string;
  /** Días vencidos al momento del enqueue (para idempotencia). */
  daysOverdue: number;
}

/** Una factura de un recordatorio (sola o agrupada con otras del inquilino). */
interface ReminderInvoice {
  id: string;
  number: string;
  pending: number;
  dueDate: Date | null;
}

export interface ExecuteActionJobData {
  tenantId: string;
  actionId: string;
}

/**
 * Gestion de impagos. Estrategia:
 *
 * 1. **Cron diario** marca como `overdue` las invoices con
 *    `due_date < now()` que sigan en `issued` (lo dispara `DunningCron`).
 * 2. Encola un job `process-invoice` por cada factura recien overdue.
 * 3. El worker, segun los dias vencidos, programa una o varias
 *    `dunning_actions` en BD (`status = scheduled`, `scheduledFor`).
 *    Calendario por defecto:
 *      - dia +1: email_reminder (cordial)
 *      - dia +7: email_reminder (con recargo)
 *      - dia +14: access_block (bloqueo de acceso al trastero;
 *                 sincroniza con Fase 5)
 *      - dia +30: legal_notice (escalado manual al admin)
 * 4. El mismo cron diario despacha las acciones cuyo `scheduledFor <=
 *    now()` enviando emails/SMS o activando los flags correspondientes.
 *
 * NOTA Sub-bloque 14A.1: el `@Cron` y el `@Processor` se han extraido
 * a `DunningProcessor` (en `dunning.processor.ts`) para registrarlos
 * solo cuando `ENABLE_WORKERS_IN_API=true`. Este service queda como
 * logica pura y NO se registra como provider salvo cuando los workers
 * estan activos (porque no se usa desde ningun controller HTTP).
 */
@Injectable()
export class DunningService {
  private readonly logger = new Logger(DunningService.name);

  constructor(
    @InjectQueue(QUEUE_DUNNING) private readonly queue: Queue,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly communications: CommunicationsService,
    private readonly events: EventEmitter2,
    private readonly invoices: InvoicesService,
    private readonly config: ConfigService<Env, true>,
    private readonly access: AccessIntegrationsService,
    private readonly collections: CollectionsService,
    private readonly whatsapp: WhatsappCampaignSender,
  ) {}

  /**
   * Marca overdue + encola process-invoice por cada factura recien
   * vencida + ejecuta acciones pendientes. Llamado por `DunningProcessor`
   * desde el cron diario 06:00 UTC.
   */
  async dailyTick(): Promise<void> {
    // Negocio parado: el reloj de los impagos de sus inquilinos se para (cada
    // día se aplazan sus acciones un día, conservando el espacio entre ellas).
    // Al reactivarse sigue donde estaba, sin disparar todo de golpe.
    await this.admin.$executeRaw`
      UPDATE dunning_actions
         SET scheduled_for = scheduled_for + interval '1 day'
       WHERE status = 'scheduled'
         AND tenant_id IN (
           SELECT t.id FROM tenants t LEFT JOIN tenant_subscriptions s ON s.tenant_id = t.id
            WHERE t.deleted_at IS NOT NULL OR t.status IN ('suspended', 'cancelled')
               OR (NOT t.billing_exempt AND s.status = 'expired'))`;
    // Candidatas: vencen como muy tarde hoy (UTC). Cada negocio cuenta en su
    // zona: el día del vencimiento aún se puede pagar; vence al día siguiente.
    const candidates = await this.admin.invoice.findMany({
      where: {
        status: 'issued',
        dueDate: { lt: new Date(Date.now() + DAY) },
        // Una rectificativa de abono (importe ≤ 0) no se reclama.
        total: { gt: 0 },
        // Un justificante de fianza no es una factura: se cobra con la suya
        // (reserva online) o en el local; no lleva recordatorios propios. Un
        // saldo del sistema anterior, sí, pero solo si se activaron a mano.
        kind: RECEIVABLE_KIND,
        dunningPaused: false,
        // Con un cobro en marcha (adeudo que liquida en días o remesa SEPA sin
        // confirmar) no se da por vencida: el inquilino ya está pagando.
        ...NO_PAYMENT_IN_FLIGHT,
      },
      select: {
        id: true,
        tenantId: true,
        dueDate: true,
        customerId: true,
        invoiceNumber: true,
        total: true,
        tenant: { select: { timezone: true } },
      },
    });
    const todayByZone = new Map<string, Date>();
    const todayIn = (tz: string) => {
      let d = todayByZone.get(tz);
      if (!d) {
        d = todayInTimezone(tz);
        todayByZone.set(tz, d);
      }
      return d;
    };
    const justOverdue = candidates.filter(
      (i) => i.dueDate && i.dueDate < todayIn(i.tenant.timezone ?? 'Europe/Madrid'),
    );
    if (justOverdue.length > 0) {
      await this.admin.invoice.updateMany({
        where: { id: { in: justOverdue.map((i) => i.id) } },
        data: { status: 'overdue' },
      });
      for (const inv of justOverdue) {
        const daysOverdue = this.daysBetween(inv.dueDate!, new Date());
        await this.queue.add(JOB_DUNNING_PROCESS_INVOICE, {
          tenantId: inv.tenantId,
          invoiceId: inv.id,
          daysOverdue,
        } satisfies ProcessInvoiceJobData);
        // Evento de dominio: dispara automations y los webhooks salientes
        // `invoice.overdue` (declarados desde Fase 14 pero sin emisor hasta
        // ahora, igual que le pasaba a invoice_issued).
        const payload: DomainEventPayload = {
          tenantId: inv.tenantId,
          entityType: 'invoice',
          entityId: inv.id,
          customerId: inv.customerId,
          recipientEmail: null,
          scope: {
            invoice: {
              number: inv.invoiceNumber,
              total: Number(inv.total).toFixed(2),
              dueDate: inv.dueDate ? inv.dueDate.toISOString() : null,
            },
          },
        };
        this.events.emit(DOMAIN_EVENTS.invoice_overdue, payload);
      }
      this.logger.log(`Marcadas ${justOverdue.length} facturas como overdue`);
    }
    await this.scheduleMissingCalendars(justOverdue.map((i) => i.id));
    // Despachar acciones programadas.
    await this.dispatchDueActions();
  }

  /**
   * Vencidas sin calendario: el repaso anterior se cortó (despliegue, Redis) entre
   * marcarlas y programarlas. Solo las recientes, y con más de dos días de retraso
   * se cuenta desde hoy, para no disparar de golpe recargo y corte de acceso. Una con
   * acciones (también canceladas) no se toca.
   */
  private async scheduleMissingCalendars(justQueued: string[]): Promise<void> {
    const now = Date.now();
    await sweep(
      {
        logger: this.logger,
        task: 'facturas vencidas sin calendario de impago',
        page: (after, take) =>
          this.admin.invoice.findMany({
            where: {
              AND: [afterId(after), { id: { notIn: justQueued } }],
              status: 'overdue',
              deletedAt: null,
              kind: RECEIVABLE_KIND,
              dunningPaused: false,
              total: { gt: 0 },
              dueDate: { gte: new Date(now - MISSING_CALENDAR_WINDOW_DAYS * DAY) },
              dunningActions: { none: {} },
              ...NO_PAYMENT_IN_FLIGHT,
            },
            select: { id: true, tenantId: true, dueDate: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (inv) => {
        const late = this.daysBetween(inv.dueDate!, new Date(now));
        await this.scheduleActions(
          { tenantId: inv.tenantId, invoiceId: inv.id, daysOverdue: late },
          late > 2 ? new Date(now) : undefined,
        );
      },
    );
  }

  /** Dispatch del job BullMQ desde `DunningProcessor.process`. */
  async handleJob(
    jobName: string,
    data: ProcessInvoiceJobData | ExecuteActionJobData,
  ): Promise<{ ok: boolean }> {
    if (jobName === JOB_DUNNING_PROCESS_INVOICE) {
      await this.scheduleActions(data as ProcessInvoiceJobData);
      return { ok: true };
    }
    if (jobName === JOB_DUNNING_EXECUTE_ACTION) {
      await this.executeAction(data as ExecuteActionJobData);
      return { ok: true };
    }
    return { ok: false };
  }

  /**
   * Se activan a mano los recordatorios de saldos del sistema anterior: los ya
   * vencidos se programan desde hoy (no desde su vencimiento original, que
   * dispararía todos los pasos de golpe, el corte de acceso incluido). Los que
   * aún no vencen los recoge el repaso diario al vencer.
   */
  @OnEvent(DOMAIN_EVENTS.invoice_reminders_enabled, { async: true, promisify: true })
  async onRemindersEnabled(payload: InvoiceRemindersEnabledPayload): Promise<void> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: payload.tenantId },
      select: { timezone: true },
    });
    const today = todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
    const rows = await this.admin.invoice.findMany({
      where: {
        id: { in: payload.invoiceIds },
        tenantId: payload.tenantId,
        dunningPaused: false,
        status: { in: ['issued', 'overdue'] },
        dueDate: { lt: today },
      },
      select: { id: true, status: true },
    });
    for (const row of rows) {
      if (row.status === 'issued') {
        await this.admin.invoice.updateMany({
          where: { id: row.id, status: 'issued' },
          data: { status: 'overdue' },
        });
      }
      try {
        await this.scheduleActions(
          { tenantId: payload.tenantId, invoiceId: row.id, daysOverdue: 0 },
          today,
        );
      } catch (err) {
        this.logger.warn(
          `No se pudo programar el escalado del saldo ${row.id}: ${(err as Error).message}`,
        );
      }
    }
  }

  private async scheduleActions(data: ProcessInvoiceJobData, fromDate?: Date): Promise<void> {
    const invoice = await this.admin.invoice.findUnique({
      where: { id: data.invoiceId },
      select: { dueDate: true, status: true, lateFeeForInvoiceId: true, kind: true },
    });
    if (!invoice || (invoice.status !== 'issued' && invoice.status !== 'overdue')) return;
    if (!invoice.dueDate) return;
    const base = fromDate ?? invoice.dueDate;
    // Un saldo del sistema anterior no lleva recargo por mora (no es factura nuestra).
    const isLegacy = invoice.kind === 'legacy_balance';
    const tenant = await this.admin.tenant.findUnique({
      where: { id: data.tenantId },
      select: {
        lateFeeEnabled: true,
        lateFeeGraceDays: true,
        accessCutMode: true,
        accessCutDays: true,
        collectionsOpenAfterDays: true,
        dunningFirstReminderDays: true,
        dunningSecondReminderDays: true,
      },
    });
    const isLateFee = !!invoice.lateFeeForInvoiceId;
    const calendar = dunningCalendar(
      // Un recargo no lleva otro recargo.
      {
        enabled: !!tenant?.lateFeeEnabled && !isLateFee && !isLegacy,
        graceDays: tenant?.lateFeeGraceDays ?? 0,
      },
      // Un recargo solo se recuerda: no corta el acceso ni abre un expediente
      // por sí solo (va con la factura de la que sale).
      isLateFee
        ? { mode: 'none', days: 0 }
        : { mode: tenant?.accessCutMode ?? 'all', days: tenant?.accessCutDays ?? 14 },
      tenant?.collectionsOpenAfterDays ?? 30,
      {
        first: tenant?.dunningFirstReminderDays ?? 1,
        second: tenant?.dunningSecondReminderDays ?? 7,
      },
    ).filter((step) => !isLateFee || step.type !== 'legal_notice');
    for (const step of calendar) {
      const scheduledFor = new Date(base);
      scheduledFor.setUTCDate(scheduledFor.getUTCDate() + step.daysAfter);
      // Si ya existe una accion del mismo tipo para esta invoice, no duplicar.
      const existing = await this.admin.dunningAction.findFirst({
        where: {
          tenantId: data.tenantId,
          invoiceId: data.invoiceId,
          actionType: step.type,
          status: { in: ['scheduled', 'executed'] },
          supersededAt: null,
        },
      });
      if (existing) continue;
      try {
        await this.admin.dunningAction.create({
          data: {
            tenantId: data.tenantId,
            invoiceId: data.invoiceId,
            actionType: step.type,
            status: 'scheduled',
            scheduledFor,
          },
        });
      } catch (err) {
        // Índice parcial dunning_actions_active_unique: otro run concurrente ya
        // agendó este paso → idempotente, se salta.
        if (isUniqueViolation(err)) continue;
        throw err;
      }
    }
  }

  /** Todas las acciones que tocan hoy, por lotes y de la más antigua a la más nueva. */
  private async dispatchDueActions(): Promise<void> {
    const now = new Date();
    await sweepPages(
      {
        logger: this.logger,
        task: 'acciones de impago',
        batch: DISPATCH_BATCH,
        page: (after, take) => {
          const [at, id] = after?.split('|') ?? [];
          return this.admin.dunningAction.findMany({
            where: {
              status: 'scheduled',
              scheduledFor: { lte: now },
              tenant: OPERATING_TENANT,
              // Por valores: las ya despachadas pueden haberse ejecutado entretanto.
              ...(at && id
                ? {
                    OR: [
                      { scheduledFor: { gt: new Date(at) } },
                      { scheduledFor: new Date(at), id: { gt: id } },
                    ],
                  }
                : {}),
            },
            select: { id: true, tenantId: true, scheduledFor: true },
            orderBy: [{ scheduledFor: 'asc' }, { id: 'asc' }],
            take,
          });
        },
        key: (a) => `${a.scheduledFor.toISOString()}|${a.id}`,
      },
      async (due) => {
        await this.queue.addBulk(
          due.map((action) => ({
            name: JOB_DUNNING_EXECUTE_ACTION,
            data: {
              tenantId: action.tenantId,
              actionId: action.id,
            } satisfies ExecuteActionJobData,
          })),
        );
      },
    );
  }

  /** La acción no toca hoy (se está cobrando o hay un plan): mañana se vuelve a mirar. */
  private async postpone(actionId: string): Promise<void> {
    await this.admin.dunningAction.updateMany({
      where: { id: actionId, status: 'scheduled' },
      data: { scheduledFor: new Date(Date.now() + DAY) },
    });
  }

  private async executeAction(data: ExecuteActionJobData): Promise<void> {
    const action = await this.admin.dunningAction.findUnique({
      where: { id: data.actionId },
    });
    if (!action || action.status !== 'scheduled') return;
    // Ya estaba en la cola cuando el negocio dejó de poder actuar.
    if (await tenantHold(this.admin, action.tenantId)) return;
    const invoice = await this.admin.invoice.findUnique({
      where: { id: action.invoiceId },
      select: {
        status: true,
        dunningPaused: true,
        kind: true,
        legacyNumber: true,
        customerId: true,
        contractId: true,
        invoiceNumber: true,
        total: true,
        amountPaid: true,
        amountRefunded: true,
        dueDate: true,
        customer: {
          select: {
            email: true,
            billingEmail: true,
            firstName: true,
            lastName: true,
            companyName: true,
            customerType: true,
            locale: true,
            phone: true,
            whatsappOptOutAt: true,
          },
        },
      },
    });
    // Solo se reclama lo que sigue pendiente: pagada, anulada con una
    // rectificativa (`rectified`), reembolsada o cancelada → la acción se cancela.
    // Saldo del sistema anterior con los recordatorios pausados: no se reclama.
    if (
      !invoice ||
      invoice.dunningPaused ||
      (invoice.status !== 'issued' && invoice.status !== 'overdue')
    ) {
      await this.admin.dunningAction.update({
        where: { id: action.id },
        data: { status: 'cancelled', executedAt: new Date() },
      });
      return;
    }
    // Un saldo del sistema anterior se reclama con el número de su factura
    // original, que es el que conoce el inquilino.
    if (invoice.kind === 'legacy_balance' && invoice.legacyNumber) {
      invoice.invoiceNumber = invoice.legacyNumber;
    }
    // Cobro en marcha: no se reclama, ni se recarga, ni se corta el acceso. La
    // acción sigue programada y se vuelve a mirar al día siguiente (si el cobro
    // se confirma, la factura queda pagada y la acción se cancela; si falla, se
    // ejecuta entonces).
    if (await hasPaymentInFlight(this.admin, action.invoiceId)) {
      this.logger.log(
        `dunning.${action.actionType}: ${invoice.invoiceNumber} tiene un cobro en curso; se aplaza`,
      );
      await this.postpone(action.id);
      return;
    }

    // Plan de pago activo y al día: el escalado se pausa (la acción sigue
    // programada; si el plan se rompe o se cancela, se ejecuta entonces).
    if (await invoiceInActivePlan(this.admin, action.invoiceId)) {
      this.logger.log(
        `dunning.${action.actionType}: ${invoice.invoiceNumber} está en un plan de pago; se aplaza`,
      );
      await this.postpone(action.id);
      return;
    }

    // Fase 8D: efectos colaterales segun action_type:
    //   - email_reminder: encolar email via CommunicationsService (outbox).
    //   - access_block: suspender credenciales del customer via
    //     AccessIntegrationsService.suspendForDunning (Fase 7+8).
    //   - legal_notice: alerta al admin via audit; sin efecto automatico.
    let result: Record<string, string | boolean | number> = { action: action.actionType };
    try {
      if (action.actionType === 'email_reminder' || action.actionType === 'email_reminder_final') {
        // Varias facturas del inquilino con recordatorio hoy: un solo correo.
        // Agrupar es una ayuda: si falla, sale el recordatorio de esta sola.
        const merged = await this.sendMergedReminder(action, invoice).catch((err: unknown) => {
          this.logger.warn(
            `dunning.${action.actionType}: no se ha podido agrupar ${invoice.invoiceNumber} (${err instanceof Error ? err.message : String(err)}); va sola`,
          );
          return null;
        });
        const stage = action.actionType === 'email_reminder_final' ? 'final' : 'first';
        if (merged) {
          result = { ...result, emailEnqueued: true, invoicesInEmail: merged.length };
        } else {
          const sent = await this.sendReminderEmail(
            action.tenantId,
            action.invoiceId,
            invoice,
            stage,
          );
          result = { ...result, emailEnqueued: sent };
        }
        // También por WhatsApp, si el negocio lo tiene activado. Nunca bloquea
        // el recordatorio por correo.
        const whatsapp = await this.sendWhatsappReminder(
          action.tenantId,
          action.invoiceId,
          invoice,
          merged ?? [
            {
              id: action.invoiceId,
              number: invoice.invoiceNumber,
              pending: subtractAmounts(
                subtractAmounts(invoice.total, invoice.amountPaid),
                invoice.amountRefunded,
              ),
              dueDate: invoice.dueDate,
            },
          ],
          stage,
        ).catch((err: unknown) => {
          this.logger.warn(
            `dunning.${action.actionType}: WhatsApp sin enviar para ${invoice.invoiceNumber}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return 'error';
        });
        if (whatsapp !== 'off') result = { ...result, whatsapp };
      }
      if (action.actionType === 'access_block') {
        // `accessBlocked` dice lo que pasó de verdad: el panel, el área de
        // clientes y la vuelta del acceso al pagar se fían de este dato.
        const cut = invoice.customerId
          ? await this.access.suspendForDunning({
              tenantId: action.tenantId,
              customerId: invoice.customerId,
              invoiceId: action.invoiceId,
            })
          : ({ applied: false, skipped: 'no_customer' } as const);
        result = cut.applied
          ? { ...result, accessBlocked: true, suspended: cut.suspended }
          : { ...result, accessBlocked: false, accessCutSkipped: cut.skipped };
      }
      if (action.actionType === 'legal_notice') {
        // Abre un expediente de impago si el negocio los usa; si no (o el
        // contrato ya terminó), avisa al equipo de que toca decidir qué hacer.
        const outcome = await this.collections.openFromDunning(action.tenantId, action.invoiceId);
        result = {
          ...result,
          collectionsCaseOpened: outcome === 'opened' || outcome === 'exists',
          outcome,
        };
      }
      if (action.actionType === 'late_fee') {
        // Re-chequea el opt-in (pudo desactivarse tras agendar). Idempotente:
        // createLateFee lanza si ya existe un recargo para esta factura.
        const tenant = await this.admin.tenant.findUnique({
          where: { id: action.tenantId },
          select: { lateFeeEnabled: true },
        });
        if (tenant?.lateFeeEnabled) {
          try {
            const fee = await this.invoices.createLateFee({
              tenantId: action.tenantId,
              invoiceId: action.invoiceId,
              userId: null,
            });
            result = { ...result, lateFeeInvoiceId: fee.id };
          } catch (err) {
            // Ya tenía recargo (puesto a mano): el paso está hecho. Un recargo
            // configurado a 0 no se puede aplicar nunca: se salta (no se
            // reprograma cada día).
            const code = errorCode(err);
            if (code === 'late_fee_already_applied') {
              result = { ...result, lateFeeSkipped: 'already_applied' };
            } else if (code === 'late_fee_zero') {
              result = { ...result, lateFeeSkipped: 'zero_amount' };
            } else {
              throw err;
            }
          }
        } else {
          result = { ...result, lateFeeSkipped: 'disabled' };
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Un corte o un recargo que fallan no se dan por hechos: siguen
      // programados y se reintentan en el repaso del día siguiente.
      if (action.actionType === 'access_block' || action.actionType === 'late_fee') {
        this.logger.error(
          `dunning.${action.actionType} sin aplicar en ${action.invoiceId}: ${message}`,
        );
        await this.admin.dunningAction.update({
          where: { id: action.id },
          data: {
            notes: `Último intento fallido: ${message}`.slice(0, 500),
            scheduledFor: new Date(Date.now() + DAY),
          },
        });
        return;
      }
      result = { ...result, error: message };
      this.logger.warn(
        `dunning.${action.actionType} fallo lateral pero marcamos executed: ${message}`,
      );
    }
    await this.admin.dunningAction.update({
      where: { id: action.id },
      data: {
        status: 'executed',
        executedAt: new Date(),
        result,
      },
    });
    await this.audit.write({
      tenantId: action.tenantId,
      action: `dunning.${action.actionType}.executed`,
      entityType: 'DunningAction',
      entityId: action.id,
      changes: { invoiceId: action.invoiceId, invoiceNumber: invoice.invoiceNumber },
    });
    if (result.accessBlocked === true && invoice.customerId) {
      await this.access.restoreIfPaidMeanwhile(action.tenantId, invoice.customerId);
    }
    this.logger.log(`Dunning ${action.actionType} ejecutada para invoice ${action.invoiceId}`);
  }

  /**
   * Encola el recordatorio de pago en el outbox de comunicaciones usando la
   * plantilla `invoice_overdue_email` (trigger `invoice_overdue`, que aplica
   * su whitelist de variables). Devuelve `false` sin lanzar cuando no hay
   * customer o email — un impago de una factura simplificada (F2) sin
   * destinatario es valido y no debe romper la ejecucion de la accion.
   */
  private async sendReminderEmail(
    tenantId: string,
    invoiceId: string,
    invoice: {
      invoiceNumber: string;
      total: Prisma.Decimal;
      amountPaid: Prisma.Decimal;
      amountRefunded: Prisma.Decimal;
      dueDate: Date | null;
      customerId: string | null;
      contractId: string | null;
      customer: {
        email: string | null;
        billingEmail?: string | null;
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
        customerType: CustomerType;
        locale?: string | null;
      } | null;
    },
    stage: 'first' | 'final' = 'first',
  ): Promise<boolean> {
    const customer = invoice.customer;
    const locale = emailLocale(customer?.locale);
    if (!invoice.customerId || !customer?.email) {
      this.logger.warn(
        `dunning.email_reminder: factura ${invoice.invoiceNumber} sin customer/email; no se envia recordatorio`,
      );
      return false;
    }

    const amountPending = subtractAmounts(
      subtractAmounts(invoice.total, invoice.amountPaid),
      invoice.amountRefunded,
    );
    const daysOverdue = invoice.dueDate ? this.daysBetween(invoice.dueDate, new Date()) : 0;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true, customDomain: true, customDomainVerifiedAt: true },
    });
    // El primer aviso lo sustituye una automatización propia de «factura
    // vencida» si el tenant la tiene activa (si no, el inquilino recibiría dos).
    if (stage === 'first' && (await this.hasOverdueAutomation(tenantId))) {
      this.logger.log(
        `dunning.email_reminder: ${invoice.invoiceNumber} lo cubre una automatización del tenant`,
      );
      return false;
    }

    // El segundo aviso solo menciona el corte si de verdad va a llegar.
    const cutAhead = stage === 'final' && (await this.accessCutAhead(tenantId, [invoiceId]));
    await this.communications.enqueue({
      tenantId,
      channel: 'email',
      recipient: customer.billingEmail ?? customer.email,
      invoiceId,
      contractId: invoice.contractId,
      templateCode:
        stage === 'final'
          ? cutAhead
            ? 'invoice_overdue_final_email'
            : 'invoice_overdue_final_nocut_email'
          : 'invoice_overdue_email',
      trigger: 'invoice_overdue',
      variables: {
        customer: {
          firstName: customer.firstName ?? '',
          displayName: this.customerDisplayName(customer),
        },
        invoice: {
          number: invoice.invoiceNumber,
          total: formatEur(invoice.total, locale),
          amountPending: formatEur(amountPending, locale),
          dueDate: invoice.dueDate ? formatDateLong(invoice.dueDate, 'Europe/Madrid', locale) : '',
          daysOverdue,
        },
        portal: {
          url: tenant
            ? tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant)
            : '',
        },
        tenant: { name: tenant?.name ?? '' },
      },
      customerId: invoice.customerId,
      source: stage === 'final' ? 'dunning.email_reminder_final' : 'dunning.email_reminder',
    });
    this.logger.log(
      `dunning.email_reminder: recordatorio encolado para invoice ${invoiceId} -> ${customer.email}`,
    );
    return true;
  }

  /**
   * Un inquilino con varias facturas a las que les toca recordatorio en las
   * próximas horas recibe UN correo que las lista; las demás acciones quedan
   * hechas («en el mismo correo»). Devuelve cuántas facturas lleva, o null si
   * no hay otras (sale el recordatorio de siempre).
   */
  private async sendMergedReminder(
    action: { id: string; tenantId: string; invoiceId: string; actionType: string },
    invoice: {
      invoiceNumber: string;
      total: Prisma.Decimal;
      amountPaid: Prisma.Decimal;
      amountRefunded: Prisma.Decimal;
      dueDate: Date | null;
      customerId: string | null;
      customer: {
        email: string | null;
        billingEmail?: string | null;
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
        customerType: CustomerType;
        locale?: string | null;
      } | null;
    },
  ): Promise<ReminderInvoice[] | null> {
    const email = invoice.customer?.billingEmail ?? invoice.customer?.email;
    if (!invoice.customerId || !email) return null;
    const final = action.actionType === 'email_reminder_final';
    const siblings = await this.admin.dunningAction.findMany({
      where: {
        tenantId: action.tenantId,
        actionType: action.actionType as 'email_reminder' | 'email_reminder_final',
        status: 'scheduled',
        supersededAt: null,
        id: { not: action.id },
        invoiceId: { not: action.invoiceId },
        scheduledFor: { lte: new Date(Date.now() + 18 * 3_600_000) },
        invoice: {
          customerId: invoice.customerId,
          status: { in: ['issued', 'overdue'] },
          deletedAt: null,
          ...NO_PAYMENT_IN_FLIGHT,
        },
      },
      select: {
        id: true,
        invoiceId: true,
        invoice: {
          select: {
            invoiceNumber: true,
            total: true,
            amountPaid: true,
            amountRefunded: true,
            dueDate: true,
          },
        },
      },
    });
    const eligible: typeof siblings = [];
    for (const s of siblings) {
      if (!(await invoiceInActivePlan(this.admin, s.invoiceId))) eligible.push(s);
    }
    if (eligible.length === 0) return null;
    // El primer aviso lo sustituye una automatización propia si la hay.
    if (!final && (await this.hasOverdueAutomation(action.tenantId))) return null;

    const tenant = await this.admin.tenant.findUnique({
      where: { id: action.tenantId },
      select: {
        name: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
        timezone: true,
      },
    });
    if (!tenant) return null;
    const pending = (i: {
      total: Prisma.Decimal;
      amountPaid: Prisma.Decimal;
      amountRefunded: Prisma.Decimal;
    }) => subtractAmounts(subtractAmounts(i.total, i.amountPaid), i.amountRefunded);
    // Se reservan antes de enviar: dos procesos a la vez no mandan dos correos,
    // y si el envío falla vuelven a quedar programadas.
    const claimed: typeof eligible = [];
    for (const s of eligible) {
      const { count } = await this.admin.dunningAction.updateMany({
        where: { id: s.id, status: 'scheduled' },
        data: {
          status: 'executed',
          executedAt: new Date(),
          result: { action: action.actionType, emailEnqueued: true, mergedInto: action.id },
        },
      });
      if (count === 1) claimed.push(s);
    }
    if (claimed.length === 0) return null;
    const list = [
      {
        id: action.invoiceId,
        number: invoice.invoiceNumber,
        pending: pending(invoice),
        dueDate: invoice.dueDate,
      },
      ...claimed.map((s) => ({
        id: s.invoiceId,
        number: s.invoice.invoiceNumber,
        pending: pending(s.invoice),
        dueDate: s.invoice.dueDate,
      })),
    ];
    const summary = buildReminderSummary({
      tenantName: tenant.name,
      customerName:
        (invoice.customer?.customerType === 'business'
          ? invoice.customer.companyName
          : invoice.customer?.firstName) ?? '',
      locale: emailLocale(invoice.customer?.locale),
      invoices: list,
      portalUrl: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
      final,
      accessCutAhead: final
        ? await this.accessCutAhead(
            action.tenantId,
            list.map((i) => i.id),
          )
        : false,
      today: todayInTimezone(tenant.timezone),
    });
    try {
      await this.communications.enqueue({
        tenantId: action.tenantId,
        channel: 'email',
        recipient: email,
        subject: summary.subject,
        bodyText: summary.text,
        customerId: invoice.customerId,
        invoiceId: action.invoiceId,
        variables: { invoiceIds: list.map((i) => i.id) },
        source: 'dunning.reminder_summary',
      });
    } catch (err) {
      await this.admin.dunningAction.updateMany({
        where: { id: { in: claimed.map((s) => s.id) } },
        data: { status: 'scheduled', executedAt: null, result: Prisma.DbNull },
      });
      throw err;
    }
    return list;
  }

  /**
   * El recordatorio por WhatsApp (si el negocio lo tiene activado): dentro de
   * las 24 h desde el último mensaje del inquilino, el texto de la plantilla
   * «Recordatorio de pago por WhatsApp»; fuera, su plantilla de Meta. Respeta
   * la baja de WhatsApp del inquilino y queda en Comunicaciones. Devuelve qué
   * pasó (`off` = no aplica y no se anota nada).
   */
  private async sendWhatsappReminder(
    tenantId: string,
    invoiceId: string,
    invoice: {
      customerId: string | null;
      contractId: string | null;
      customer: {
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
        customerType: CustomerType;
        locale?: string | null;
        phone?: string | null;
        whatsappOptOutAt?: Date | null;
      } | null;
    },
    list: ReminderInvoice[],
    stage: 'first' | 'final',
  ): Promise<string> {
    const customer = invoice.customer;
    if (!invoice.customerId || !customer?.phone) return 'off';
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        dunningWhatsappReminders: true,
        name: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
      },
    });
    if (!tenant?.dunningWhatsappReminders) return 'off';
    if (!(await this.whatsapp.ready(tenantId))) return 'off';
    // El primer aviso lo sustituye una automatización propia (como el correo).
    if (stage === 'first' && (await this.hasOverdueAutomation(tenantId))) return 'off';

    const source =
      stage === 'final' ? 'dunning.whatsapp_reminder_final' : 'dunning.whatsapp_reminder';
    const record = async (data: {
      status: 'sent' | 'failed' | 'skipped';
      recipient: string;
      bodyText: string;
      providerMessageId?: string;
      errorMessage?: string;
      template?: { name: string; language: string; params: string[] } | null;
    }) => {
      const now = new Date();
      await this.admin.communication.create({
        data: {
          tenantId,
          channel: 'whatsapp',
          status: data.status,
          recipient: data.recipient,
          subject: stage === 'final' ? 'Segundo recordatorio de pago' : 'Recordatorio de pago',
          bodyText: data.bodyText,
          customerId: invoice.customerId,
          invoiceId,
          contractId: invoice.contractId,
          variables: { invoiceIds: list.map((i) => i.id) },
          source,
          provider: 'whatsapp_business',
          providerMessageId: data.providerMessageId ?? null,
          ...(data.template
            ? {
                whatsappTemplateName: data.template.name,
                whatsappTemplateLanguage: data.template.language,
                whatsappTemplateParams: Object.fromEntries(
                  data.template.params.map((v, i) => [String(i + 1), v]),
                ),
              }
            : {}),
          ...(data.status === 'sent'
            ? { sentAt: now }
            : data.status === 'failed'
              ? { failedAt: now, errorMessage: data.errorMessage ?? null }
              : { errorMessage: data.errorMessage ?? null }),
        },
      });
    };
    if (customer.whatsappOptOutAt) {
      await record({
        status: 'skipped',
        recipient: customer.phone,
        bodyText: 'Recordatorio de pago por WhatsApp',
        errorMessage: 'El inquilino se ha dado de baja de los mensajes por WhatsApp',
      });
      return 'opted_out';
    }

    const locale = emailLocale(customer.locale);
    const total = list.reduce((acc, i) => addAmounts(acc, i.pending), 0);
    const scope: Record<string, unknown> = {
      customer: {
        firstName: customer.firstName ?? '',
        displayName: this.customerDisplayName(customer),
      },
      invoice: {
        number: list.map((i) => i.number).join(', '),
        amountPending: formatEur(total, locale),
        dueDate: list[0]?.dueDate ? formatDateLong(list[0].dueDate, 'Europe/Madrid', locale) : '',
      },
      portal: {
        url: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
      },
      tenant: { name: tenant.name },
    };
    const row = await this.admin.messageTemplate.findUnique({
      where: { tenantId_code: { tenantId, code: DUNNING_WHATSAPP_TEMPLATE_CODE } },
      select: {
        bodyText: true,
        isActive: true,
        deletedAt: true,
        whatsappTemplateName: true,
        whatsappTemplateLanguage: true,
        whatsappTemplateVariables: true,
      },
    });
    const usable = row && !row.deletedAt && row.isActive ? row : null;
    // Un inquilino en inglés recibe el texto por defecto en inglés si el negocio no lo cambió.
    const sourceText =
      !usable || (locale === 'en' && usable.bodyText === DUNNING_WHATSAPP_DEFAULT_TEXT)
        ? locale === 'en'
          ? DUNNING_WHATSAPP_DEFAULT_TEXT_EN
          : DUNNING_WHATSAPP_DEFAULT_TEXT
        : usable.bodyText;
    const text = renderText(sourceText, scope, TEMPLATE_VARIABLES_BY_TRIGGER.invoice_overdue);
    const flat: Record<string, unknown> = {
      'customer.firstName': customer.firstName || (locale === 'en' ? 'there' : 'cliente'),
      'customer.displayName': this.customerDisplayName(customer),
      'invoice.number': (scope.invoice as Record<string, unknown>).number,
      'invoice.amountPending': (scope.invoice as Record<string, unknown>).amountPending,
      'invoice.dueDate': (scope.invoice as Record<string, unknown>).dueDate,
      'portal.url': (scope.portal as Record<string, unknown>).url,
      'tenant.name': tenant.name,
    };
    const template = usable?.whatsappTemplateName
      ? {
          name: usable.whatsappTemplateName,
          language: usable.whatsappTemplateLanguage ?? 'es',
          params: Object.values(
            buildWhatsappTemplateParams(
              usable.whatsappTemplateVariables.length > 0
                ? usable.whatsappTemplateVariables
                : [...DUNNING_WHATSAPP_TEMPLATE_VARIABLES],
              flat,
            ),
          ),
        }
      : null;
    const res = await this.whatsapp.sendNotice({
      tenantId,
      phone: customer.phone,
      contactName: this.customerDisplayName(customer),
      customerId: invoice.customerId,
      text,
      template,
    });
    if (res.ok) {
      await record({
        status: 'sent',
        recipient: res.waId,
        bodyText: res.body,
        providerMessageId: res.messageId,
        template: res.via === 'template' ? template : null,
      });
      return res.via === 'template' ? 'template' : 'sent';
    }
    await record({
      status: res.skipped ? 'skipped' : 'failed',
      recipient: res.waId ?? customer.phone,
      bodyText: text,
      errorMessage: res.error,
    });
    return res.skipped ? 'skipped' : 'failed';
  }

  /** ¿Queda un corte del acceso programado para alguna de estas facturas? */
  private async accessCutAhead(tenantId: string, invoiceIds: string[]): Promise<boolean> {
    const pending = await this.admin.dunningAction.count({
      where: {
        tenantId,
        invoiceId: { in: invoiceIds },
        actionType: 'access_block',
        status: 'scheduled',
        supersededAt: null,
      },
    });
    return pending > 0;
  }

  private async hasOverdueAutomation(tenantId: string): Promise<boolean> {
    const rules = await this.admin.automationRule.count({
      where: { tenantId, trigger: 'invoice_overdue', isActive: true, actionType: 'send_email' },
    });
    return rules > 0 && (await tenantHasFeature(this.admin, tenantId, 'automations'));
  }

  private customerDisplayName(c: {
    customerType: CustomerType;
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
  }): string {
    if (c.customerType === 'business') return c.companyName ?? 'Empresa sin nombre';
    return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Sin nombre';
  }

  private daysBetween(a: Date, b: Date): number {
    const ms = b.getTime() - a.getTime();
    return Math.floor(ms / (24 * 60 * 60 * 1000));
  }
}
