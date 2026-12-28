import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { JOB_EXPIRED_REASON } from '@storageos/shared';
import { Queue } from 'bullmq';

import { type EmailLocale, emailLocale, formatDateLong, formatEur } from '../../common/format';
import { isPendingOnlineBookingInvoice } from '../../common/online-booking';
import { tenantPortalLoginUrl } from '../../common/portal-url';
import { hasPaymentInFlight } from '../../common/sepa-remittance-guard';
import { tenantHasFeature } from '../../common/tenant-features';
import { AuditService } from '../auth/audit.service';
import { CommunicationsService } from '../communications/communications.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { JOB_AUTOMATIONS_RUN, QUEUE_AUTOMATIONS } from '../queues/queues.module';

import { DOMAIN_EVENTS, type DomainEventPayload } from './domain-events';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { AutomationRule, Prisma } from '@storageos/database';
import type {
  AutomationRuleDto,
  AutomationRunDto,
  AutomationTriggerValue,
  CreateAutomationRuleInput,
  UpdateAutomationRuleInput,
} from '@storageos/shared';

interface AutomationJobData {
  tenantId: string;
  ruleId: string;
  trigger: AutomationTriggerValue;
  entityType: string;
  entityId: string;
  recipientEmail: string | null;
  recipientPhone: string | null;
  customerId: string | null;
  leadId: string | null;
  scope: Record<string, unknown>;
}

@Injectable()
export class AutomationsService {
  private readonly logger = new Logger(AutomationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly communications: CommunicationsService,
    @InjectQueue(QUEUE_AUTOMATIONS) private readonly queue: Queue,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // -----------------------------------------------------------------
  // CRUD
  // -----------------------------------------------------------------

  async list(tenantId: string): Promise<AutomationRuleDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.automationRule.findMany({
          orderBy: [{ trigger: 'asc' }, { name: 'asc' }],
          include: { template: { select: { name: true } } },
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateAutomationRuleInput;
    meta: RequestMeta;
  }): Promise<AutomationRuleDto> {
    await this.assertAction(args.tenantId, args.input.actionType, args.input.templateId ?? null);
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.automationRule.create({
          data: {
            tenantId: args.tenantId,
            name: args.input.name,
            trigger: args.input.trigger,
            actionType: args.input.actionType,
            templateId: args.input.templateId ?? null,
            conditions: args.input.conditions as Prisma.InputJsonValue,
            delayMinutes: args.input.delayMinutes,
            isActive: args.input.isActive,
          },
          include: { template: { select: { name: true } } },
        }),
      args.tenantId,
    );
    await this.writeAudit('automation_rule.created', args, created.id);
    return this.toDto(created);
  }

  async update(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: UpdateAutomationRuleInput;
    meta: RequestMeta;
  }): Promise<AutomationRuleDto> {
    const current = await this.findOrThrow(args.tenantId, args.id);
    if (args.input.actionType !== undefined || args.input.templateId !== undefined) {
      await this.assertAction(
        args.tenantId,
        args.input.actionType ?? current.actionType,
        args.input.templateId !== undefined ? args.input.templateId : current.templateId,
      );
    }
    const data: Prisma.AutomationRuleUncheckedUpdateInput = {};
    if (args.input.name !== undefined) data.name = args.input.name;
    if (args.input.trigger !== undefined) data.trigger = args.input.trigger;
    if (args.input.actionType !== undefined) data.actionType = args.input.actionType;
    if (args.input.templateId !== undefined) data.templateId = args.input.templateId;
    if (args.input.conditions !== undefined)
      data.conditions = args.input.conditions as Prisma.InputJsonValue;
    if (args.input.delayMinutes !== undefined) data.delayMinutes = args.input.delayMinutes;
    if (args.input.isActive !== undefined) data.isActive = args.input.isActive;
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.automationRule.update({
          where: { id: args.id },
          data,
          include: { template: { select: { name: true } } },
        }),
      args.tenantId,
    );
    await this.writeAudit('automation_rule.updated', args, args.id);
    return this.toDto(updated);
  }

  async remove(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
  }): Promise<void> {
    await this.findOrThrow(args.tenantId, args.id);
    await this.prisma.withTenant(
      (tx) => tx.automationRule.delete({ where: { id: args.id } }),
      args.tenantId,
    );
    await this.writeAudit('automation_rule.deleted', args, args.id);
  }

  // -----------------------------------------------------------------
  // Listeners
  // -----------------------------------------------------------------

  @OnEvent(DOMAIN_EVENTS.customer_created, { async: true, promisify: true })
  async onCustomerCreated(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('customer_created', p);
  }
  @OnEvent(DOMAIN_EVENTS.contract_signed, { async: true, promisify: true })
  async onContractSigned(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('contract_signed', p);
  }
  @OnEvent(DOMAIN_EVENTS.contract_ending_soon, { async: true, promisify: true })
  async onContractEndingSoon(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('contract_ending_soon', p);
  }
  @OnEvent(DOMAIN_EVENTS.contract_ended, { async: true, promisify: true })
  async onContractEnded(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('contract_ended', p);
  }
  @OnEvent(DOMAIN_EVENTS.invoice_issued, { async: true, promisify: true })
  async onInvoiceIssued(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('invoice_issued', p);
  }
  @OnEvent(DOMAIN_EVENTS.invoice_overdue, { async: true, promisify: true })
  async onInvoiceOverdue(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('invoice_overdue', p);
  }
  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('invoice_paid', p);
  }
  @OnEvent(DOMAIN_EVENTS.reservation_confirmed, { async: true, promisify: true })
  async onReservationConfirmed(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('reservation_confirmed', p);
  }
  @OnEvent(DOMAIN_EVENTS.lead_created, { async: true, promisify: true })
  async onLeadCreated(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('lead_created', p);
  }
  @OnEvent(DOMAIN_EVENTS.review_submitted, { async: true, promisify: true })
  async onReviewSubmitted(p: DomainEventPayload): Promise<void> {
    return this.handleEvent('review_submitted', p);
  }

  private async handleEvent(
    trigger: AutomationTriggerValue,
    payload: DomainEventPayload,
  ): Promise<void> {
    const rules = await this.admin.automationRule.findMany({
      where: { tenantId: payload.tenantId, trigger, isActive: true },
    });
    if (rules.length === 0) return;
    // Tras bajar a un plan sin automatizaciones, las reglas se conservan pero
    // no se ejecutan (igual que el FeatureGuard bloquea su gestión).
    if (!(await tenantHasFeature(this.admin, payload.tenantId, 'automations'))) {
      this.logger.log(
        `automations: tenant ${payload.tenantId} sin la funcionalidad; ${trigger} no se ejecuta`,
      );
      return;
    }
    for (const rule of rules) {
      const job: AutomationJobData = {
        tenantId: payload.tenantId,
        ruleId: rule.id,
        trigger,
        entityType: payload.entityType,
        entityId: payload.entityId,
        recipientEmail: payload.recipientEmail ?? null,
        recipientPhone: payload.recipientPhone ?? null,
        customerId: payload.customerId ?? null,
        leadId: payload.leadId ?? null,
        scope: payload.scope,
      };
      const delay = rule.delayMinutes > 0 ? rule.delayMinutes * 60_000 : 0;
      await this.queue.add(JOB_AUTOMATIONS_RUN, job, delay > 0 ? { delay } : {});
    }
  }

  /** Caducada: no se ejecuta, y queda en las ejecuciones como omitida. */
  async expireJob(job: AutomationJobData): Promise<void> {
    const rule = await this.admin.automationRule.findFirst({
      where: { id: job.ruleId, tenantId: job.tenantId },
      select: { id: true },
    });
    this.logger.warn(`Automatización ${job.ruleId} caducada: no se ejecuta`);
    if (!rule) return;
    await this.admin.automationRun.create({
      data: {
        tenantId: job.tenantId,
        ruleId: job.ruleId,
        trigger: job.trigger,
        status: 'skipped',
        entityType: job.entityType,
        entityId: job.entityId,
        eventPayload: job.scope as Prisma.InputJsonValue,
        errorMessage: JOB_EXPIRED_REASON,
        finishedAt: new Date(),
      },
    });
  }

  /** Llamado por el worker (BullMQ). */
  async runJob(input: AutomationJobData): Promise<void> {
    let job = input;
    const rule = await this.admin.automationRule.findFirst({
      where: { id: job.ruleId, tenantId: job.tenantId, isActive: true },
    });
    if (!rule) {
      this.logger.warn(`Regla ${job.ruleId} inactiva/borrada, skip`);
      return;
    }
    // Un aviso de impago con un cobro en marcha (o ya cobrado por el banco y sin
    // aplicar) espera, como el escalado: se vuelve a mirar al día siguiente.
    if (
      job.trigger === 'invoice_overdue' &&
      job.entityType === 'invoice' &&
      (await hasPaymentInFlight(this.admin.forTenant(job.tenantId), job.entityId))
    ) {
      await this.queue.add(JOB_AUTOMATIONS_RUN, job, { delay: 86_400_000 });
      return;
    }
    const run = await this.admin.automationRun.create({
      data: {
        tenantId: job.tenantId,
        ruleId: job.ruleId,
        trigger: job.trigger,
        status: 'pending',
        entityType: job.entityType,
        entityId: job.entityId,
        eventPayload: job.scope as Prisma.InputJsonValue,
      },
    });
    try {
      // Completa destinatario y variables que el evento no trae (los eventos de
      // factura no llevan el inquilino; ninguno lleva el nombre del tenant).
      const ctx = await this.enrich(job);
      if (ctx.skipReason) {
        await this.markRun(run.id, 'skipped', ctx.skipReason);
        return;
      }
      job = { ...job, ...ctx.job };
      // Sin template no se puede enviar.
      if (!rule.templateId) {
        await this.markRun(run.id, 'skipped', 'rule sin templateId');
        return;
      }
      if (rule.actionType === 'send_email' && !job.recipientEmail) {
        await this.markRun(run.id, 'skipped', 'sin recipient email');
        return;
      }
      if (rule.actionType === 'send_whatsapp' && !job.recipientPhone) {
        await this.markRun(run.id, 'skipped', 'sin recipient phone');
        return;
      }
      const recipient =
        rule.actionType === 'send_email' ? job.recipientEmail! : job.recipientPhone!;
      const channel =
        rule.actionType === 'send_email'
          ? 'email'
          : rule.actionType === 'send_whatsapp'
            ? 'whatsapp'
            : 'sms';
      const comm = await this.communications.enqueue({
        tenantId: job.tenantId,
        channel: channel as 'email' | 'whatsapp' | 'sms',
        recipient,
        templateId: rule.templateId,
        variables: job.scope,
        ...(job.customerId ? { customerId: job.customerId } : {}),
        ...(job.leadId ? { leadId: job.leadId } : {}),
        ...(job.entityType === 'contract' ? { contractId: job.entityId } : {}),
        ...(job.entityType === 'invoice' ? { invoiceId: job.entityId } : {}),
        source: `automation:${rule.id}`,
        trigger: job.trigger,
      });
      await this.admin.automationRun.update({
        where: { id: run.id },
        data: { status: 'succeeded', finishedAt: new Date(), communicationId: comm.id },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.markRun(run.id, 'failed', msg);
      throw err;
    }
  }

  /**
   * Rellena lo que falte en el job con datos de la BD: email/teléfono y datos
   * del inquilino, nombre y email del tenant y, para los eventos de factura,
   * importe pendiente, vencimiento y días de retraso. Lo que ya trae el evento
   * se respeta. Si la factura ya está pagada o anulada cuando toca enviar (regla
   * con retraso), el envío se descarta.
   */
  private async enrich(
    job: AutomationJobData,
  ): Promise<{ job: Partial<AutomationJobData>; skipReason?: string }> {
    let locale: EmailLocale = 'es';
    const scope: Record<string, unknown> = { ...job.scope };
    const out: Partial<AutomationJobData> = {};

    const tenant = await this.admin.tenant.findUnique({
      where: { id: job.tenantId },
      select: {
        name: true,
        billingEmail: true,
        slug: true,
        customDomain: true,
        customDomainVerifiedAt: true,
      },
    });
    if (tenant) {
      // Enlace al área de clientes (ver y pagar facturas).
      scope.portal = {
        url: tenantPortalLoginUrl(this.config.get('WEB_BASE_URL', { infer: true }), tenant),
      };
    }
    scope.tenant = {
      name: tenant?.name ?? '',
      contactEmail: tenant?.billingEmail ?? '',
      ...asRecord(scope.tenant),
    };

    if (job.customerId) {
      const c = await this.admin.customer.findFirst({
        where: { id: job.customerId, tenantId: job.tenantId, deletedAt: null },
        select: {
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          companyName: true,
          customerType: true,
          locale: true,
        },
      });
      // Inquilino borrado (o anonimizado) entre el evento y el envío.
      if (!c) return { job: out, skipReason: 'inquilino eliminado' };
      locale = emailLocale(c.locale);
      out.recipientEmail = job.recipientEmail ?? c.email ?? null;
      out.recipientPhone = job.recipientPhone ?? c.phone ?? null;
      const displayName =
        c.customerType === 'business'
          ? (c.companyName ?? '')
          : [c.firstName, c.lastName].filter(Boolean).join(' ');
      scope.customer = {
        firstName: c.firstName ?? '',
        lastName: c.lastName ?? '',
        displayName,
        email: c.email ?? '',
        phone: c.phone ?? '',
        ...asRecord(scope.customer),
      };
    }

    // Con retraso, el aviso puede haber dejado de tener sentido.
    const stale = await this.staleReason(job);
    if (stale) return { job: out, skipReason: stale };

    if (job.entityType === 'invoice') {
      const inv = await this.admin.invoice.findFirst({
        where: { id: job.entityId, tenantId: job.tenantId },
        select: {
          status: true,
          invoiceNumber: true,
          total: true,
          amountPaid: true,
          amountRefunded: true,
          dueDate: true,
        },
      });
      if (!inv) return { job: out, skipReason: 'factura no encontrada' };
      if (
        (job.trigger === 'invoice_issued' || job.trigger === 'invoice_overdue') &&
        (inv.status === 'paid' || inv.status === 'cancelled')
      ) {
        return { job: out, skipReason: `factura ${inv.status}` };
      }
      const pending = Number(inv.total) - Number(inv.amountPaid) - Number(inv.amountRefunded);
      const daysOverdue = inv.dueDate
        ? Math.max(0, Math.floor((Date.now() - inv.dueDate.getTime()) / 86_400_000))
        : 0;
      scope.invoice = {
        ...asRecord(scope.invoice),
        number: inv.invoiceNumber,
        total: Number(inv.total),
        amountPending: Math.max(0, pending),
        dueDate: inv.dueDate ?? '',
        daysOverdue,
      };
    }

    out.scope = humanizeScope(scope, locale);
    return { job: out };
  }

  /**
   * ¿Sigue aplicando el aviso cuando toca enviarlo? (Las facturas pagadas o
   * anuladas se comprueban más abajo, junto con sus datos.)
   */
  private async staleReason(job: AutomationJobData): Promise<string | null> {
    const where = { id: job.entityId, tenantId: job.tenantId };
    if (job.entityType === 'invoice') {
      const inv = await this.admin.invoice.findFirst({
        where,
        select: { platformPaymentId: true, contractId: true },
      });
      // Factura de suscripción (negocio propio → tenant): no es de un inquilino.
      if (inv?.platformPaymentId) return 'factura de suscripción';
      // Primera factura de una reserva online aún sin pagar: llega con el pago.
      if (
        inv &&
        job.trigger === 'invoice_issued' &&
        (await isPendingOnlineBookingInvoice(
          this.admin,
          job.tenantId,
          job.entityId,
          inv.contractId,
        ))
      ) {
        return 'reserva online pendiente de pago';
      }
    }
    if (job.entityType === 'contract') {
      const c = await this.admin.contract.findFirst({
        where,
        select: { status: true, endDate: true, deletedAt: true },
      });
      if (!c || c.deletedAt) return 'contrato eliminado';
      if (job.trigger === 'contract_signed' && c.status === 'cancelled') {
        return 'contrato cancelado';
      }
      if (job.trigger === 'contract_ending_soon') {
        if (c.status !== 'active' && c.status !== 'ending') return `contrato ${c.status}`;
        // Renovado: ya no vence pronto.
        if (!c.endDate || c.endDate.getTime() > Date.now() + 45 * 86_400_000) {
          return 'contrato renovado';
        }
      }
    }
    if (job.entityType === 'reservation' && job.trigger === 'reservation_confirmed') {
      const r = await this.admin.reservation.findFirst({ where, select: { status: true } });
      if (!r) return 'reserva eliminada';
      if (r.status === 'cancelled' || r.status === 'expired') return `reserva ${r.status}`;
    }
    if (job.entityType === 'lead' && job.trigger === 'lead_created') {
      const l = await this.admin.lead.findFirst({
        where,
        select: { status: true, deletedAt: true },
      });
      if (!l || l.deletedAt) return 'contacto eliminado';
      if (l.status === 'won' || l.status === 'lost') return `contacto ${l.status}`;
    }
    if (job.entityType === 'invoice' && job.trigger === 'invoice_paid') {
      const i = await this.admin.invoice.findFirst({ where, select: { status: true } });
      if (!i || (i.status !== 'paid' && i.status !== 'partially_refunded')) {
        return 'el cobro se revirtió';
      }
    }
    return null;
  }

  private async markRun(
    runId: string,
    status: 'succeeded' | 'failed' | 'skipped',
    error?: string,
  ): Promise<void> {
    await this.admin.automationRun.update({
      where: { id: runId },
      data: {
        status,
        finishedAt: new Date(),
        ...(error ? { errorMessage: error.slice(0, 1000) } : {}),
      },
    });
  }

  // -----------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------

  private async findOrThrow(tenantId: string, id: string): Promise<AutomationRule> {
    const row = await this.prisma.withTenant(
      (tx) => tx.automationRule.findFirst({ where: { id } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'automation_rule_not_found',
        message: 'Regla no encontrada',
      });
    }
    return row;
  }

  private async writeAudit(
    action: string,
    args: { tenantId: string; userId: string; meta: RequestMeta },
    entityId: string,
  ): Promise<void> {
    await this.audit.write({
      action,
      tenantId: args.tenantId,
      userId: args.userId,
      entityType: 'automation_rule',
      entityId,
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }

  /** Últimas ejecuciones de las reglas (todas o de una), para ver qué se envió y qué se descartó. */
  async listRuns(tenantId: string, ruleId?: string): Promise<AutomationRunDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.automationRun.findMany({
          where: ruleId ? { ruleId } : {},
          orderBy: { startedAt: 'desc' },
          take: 50,
          include: { rule: { select: { name: true } } },
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      ruleId: r.ruleId,
      ruleName: r.rule.name,
      trigger: r.trigger,
      status: r.status,
      entityType: r.entityType,
      entityId: r.entityId,
      communicationId: r.communicationId,
      errorMessage: r.errorMessage,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
    }));
  }

  /**
   * La plantilla debe ser del tenant y del mismo canal que la acción; el SMS
   * aún no tiene proveedor (fallaría siempre).
   */
  private async assertAction(
    tenantId: string,
    actionType: string,
    templateId: string | null,
  ): Promise<void> {
    if (actionType === 'send_sms') {
      throw new BadRequestException({
        code: 'sms_not_available',
        message: 'El envío por SMS aún no está disponible',
      });
    }
    if (actionType === 'send_whatsapp') this.communications.assertWhatsappAvailable();
    if (!templateId) {
      throw new BadRequestException({
        code: 'template_required',
        message: 'Elige la plantilla del mensaje',
      });
    }
    const tpl = await this.prisma.withTenant(
      (tx) =>
        tx.messageTemplate.findFirst({ where: { id: templateId }, select: { channel: true } }),
      tenantId,
    );
    if (!tpl) {
      throw new BadRequestException({
        code: 'template_not_found',
        message: 'Plantilla no encontrada',
      });
    }
    const expected = actionType === 'send_whatsapp' ? 'whatsapp' : 'email';
    if (tpl.channel !== expected) {
      throw new BadRequestException({
        code: 'template_channel_mismatch',
        message:
          expected === 'email'
            ? 'La plantilla elegida no es de email'
            : 'La plantilla elegida no es de WhatsApp',
      });
    }
  }

  private toDto(r: AutomationRule & { template?: { name: string } | null }): AutomationRuleDto {
    return {
      id: r.id,
      name: r.name,
      trigger: r.trigger,
      actionType: r.actionType,
      templateId: r.templateId,
      templateName: r.template?.name ?? null,
      conditions: (r.conditions ?? {}) as Record<string, unknown>,
      delayMinutes: r.delayMinutes,
      isActive: r.isActive,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }
}

export type { AutomationJobData };

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/** Campos de importe y fecha de las plantillas: se muestran legibles. */
const MONEY_FIELDS: Record<string, readonly string[]> = {
  contract: ['priceMonthly', 'depositAmount'],
  invoice: ['total', 'amountPending'],
};
const DATE_FIELDS: Record<string, readonly string[]> = {
  contract: ['startDate', 'endDate'],
  invoice: ['dueDate', 'paidAt'],
  reservation: ['validFrom', 'validUntil'],
};

/**
 * Los eventos traen importes y fechas en formato técnico (`121.00`,
 * `2026-10-01`) porque también alimentan los webhooks salientes; para el
 * correo se pasan a «121,00 €» y «1 de octubre de 2026».
 */
export function humanizeScope(
  scope: Record<string, unknown>,
  locale: EmailLocale = 'es',
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...scope };
  const apply = (fields: Record<string, readonly string[]>, fmt: (v: unknown) => string | null) => {
    for (const [entity, keys] of Object.entries(fields)) {
      const obj = out[entity];
      if (!obj || typeof obj !== 'object') continue;
      const copy: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
      for (const k of keys) {
        const v = fmt(copy[k]);
        if (v !== null) copy[k] = v;
      }
      out[entity] = copy;
    }
  };
  apply(MONEY_FIELDS, (v) => {
    if (typeof v === 'number') return formatEur(v, locale);
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
      return formatEur(v.trim(), locale);
    }
    return null;
  });
  apply(DATE_FIELDS, (v) => {
    if (v instanceof Date) return formatDateLong(v, 'Europe/Madrid', locale);
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : formatDateLong(d, 'Europe/Madrid', locale);
    }
    return null;
  });
  return out;
}
