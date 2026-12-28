import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import {
  allocateInstallments,
  buildInstallments,
  type CreatePaymentPlanInput,
  type PaymentPlanDto,
  type PaymentPlanStatus,
} from '@storageos/shared';

import { claimDailyCronRun } from '../../common/cron-claim';
import { customerScopeWhere } from '../../common/customer-scope';
import { type FacilityScope, invoiceFacilityWhere } from '../../common/facility-scope';
import { formatDateLong, formatEur, todayInTimezone } from '../../common/format';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { toCents } from '../../common/money';
import { afterId, sweep } from '../../common/sweep';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type InvoiceVoidedPayload,
  type PaymentPlanStatusPayload,
} from '../automations/domain-events';
import { CommunicationsService } from '../communications/communications.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

import type { Prisma } from '@storageos/database';

const OPEN_STATUSES = ['issued', 'overdue'] as const;

type Installment = { dueDate: string; amount: number };
type PlanRow = Prisma.PaymentPlanGetPayload<{
  include: {
    customer: {
      select: { firstName: true; lastName: true; companyName: true; customerType: true };
    };
    createdBy: { select: { fullName: true } };
  };
}>;

function customerName(c: PlanRow['customer']): string {
  return c.customerType === 'business'
    ? (c.companyName ?? '—')
    : [c.firstName, c.lastName].filter(Boolean).join(' ') || '—';
}

/** `YYYY-MM-DD` que existe en el calendario. */
function isRealDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Planes de pago: la deuda de un inquilino repartida en cuotas. El avance se
 * mide con lo cobrado de sus facturas desde que se creó el plan (cobre como
 * cobre: tarjeta, transferencia, Bizum, efectivo…), aplicado a las cuotas en
 * orden. Mientras el plan está activo, el escalado de impagos y los reintentos
 * de esas facturas se pausan; si una cuota pasa del plazo de gracia, se rompe.
 * Si se anula una de sus facturas, el plan se cancela (y se avisa al equipo).
 */
@Injectable()
export class PaymentPlansService {
  private readonly logger = new Logger(PaymentPlansService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly communications: CommunicationsService,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
  ) {}

  /** Avisa del cambio de estado de un plan (los expedientes de impago lo siguen). */
  private emitStatus(
    tenantId: string,
    plan: { id: string; customerId: string },
    status: PaymentPlanStatusPayload['status'],
  ): void {
    this.events.emit(DOMAIN_EVENTS.payment_plan_status, {
      tenantId,
      planId: plan.id,
      customerId: plan.customerId,
      status,
    } satisfies PaymentPlanStatusPayload);
  }

  private async tenantToday(tenantId: string): Promise<string> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { timezone: true },
    });
    return todayInTimezone(tenant?.timezone ?? 'Europe/Madrid')
      .toISOString()
      .slice(0, 10);
  }

  async list(
    tenantId: string,
    filters: { customerId?: string; status?: string; facilityId?: string },
    scope: FacilityScope = null,
  ): Promise<PaymentPlanDto[]> {
    const today = await this.tenantToday(tenantId);
    return this.prisma.withTenant(async (tx) => {
      const rows = await tx.paymentPlan.findMany({
        where: {
          ...(filters.customerId ? { customerId: filters.customerId } : {}),
          ...(filters.status ? { status: filters.status } : {}),
          // Quien solo ve unos locales, los planes de sus inquilinos.
          ...(scope || filters.facilityId
            ? {
                customer: {
                  ...customerScopeWhere(scope),
                  ...(filters.facilityId
                    ? {
                        contracts: {
                          some: { deletedAt: null, unit: { facilityId: filters.facilityId } },
                        },
                      }
                    : {}),
                },
              }
            : {}),
        },
        include: this.include,
        // Los vivos primero: con muchos planes cerrados no se quedan fuera.
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        take: 200,
      });
      return this.toDtos(tx, rows, today);
    }, tenantId);
  }

  async create(
    tenantId: string,
    userId: string,
    input: CreatePaymentPlanInput,
    scope: FacilityScope = null,
  ): Promise<PaymentPlanDto> {
    const today = await this.tenantToday(tenantId);
    if (!isRealDate(input.firstDueDate)) {
      throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida' });
    }
    if (input.firstDueDate < today) {
      throw new BadRequestException({
        code: 'first_due_in_past',
        message: 'La primera cuota no puede vencer en un día que ya ha pasado',
      });
    }
    const facility = invoiceFacilityWhere(scope);
    const plan = await this.prisma.withTenant(async (tx) => {
      // Dos personas (o dos pestañas) a la vez no crean dos planes con las
      // mismas facturas: los planes de un inquilino se crean de uno en uno.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text), hashtext(${`payment-plan:${input.customerId}`}::text))`;
      const customer = await tx.customer.findFirst({
        where: { id: input.customerId, deletedAt: null, ...customerScopeWhere(scope) },
        select: { id: true },
      });
      if (!customer) {
        throw new NotFoundException({
          code: 'customer_not_found',
          message: 'Inquilino no encontrado',
        });
      }
      const invoices = await tx.invoice.findMany({
        where: {
          customerId: input.customerId,
          deletedAt: null,
          kind: RECEIVABLE_KIND,
          status: { in: [...OPEN_STATUSES] },
          ...(facility ?? {}),
          ...(input.invoiceIds?.length ? { id: { in: input.invoiceIds } } : {}),
        },
        select: { id: true, total: true, amountPaid: true },
      });
      if (input.invoiceIds?.length && invoices.length !== input.invoiceIds.length) {
        throw new BadRequestException({
          code: 'invoice_not_payable',
          message: 'Alguna factura no es de este inquilino o ya no está pendiente.',
        });
      }
      const pendingCents = invoices.reduce(
        (s, i) => s + Math.max(0, toCents(i.total) - toCents(i.amountPaid)),
        0,
      );
      if (invoices.length === 0 || pendingCents <= 0) {
        throw new BadRequestException({
          code: 'nothing_to_split',
          message: 'Este inquilino no tiene facturas pendientes que fraccionar.',
        });
      }
      const ids = invoices.map((i) => i.id);
      const taken = await tx.paymentPlan.findFirst({
        where: { status: 'active', invoiceIds: { hasSome: ids } },
        select: { id: true },
      });
      if (taken) {
        throw new ConflictException({
          code: 'invoice_in_payment_plan',
          message: 'Alguna de estas facturas ya está en un plan de pago activo.',
        });
      }
      const installments = buildInstallments(
        pendingCents / 100,
        input.installmentsCount,
        input.firstDueDate,
        input.frequency,
      );
      return tx.paymentPlan.create({
        data: {
          tenantId,
          customerId: input.customerId,
          invoiceIds: ids,
          totalAmount: pendingCents / 100,
          paidAtStart: invoices.reduce((s, i) => s + toCents(i.amountPaid), 0) / 100,
          installments,
          graceDays: input.graceDays,
          notes: input.notes ?? null,
          createdByUserId: userId,
        },
        include: this.include,
      });
    }, tenantId);

    await this.audit.write({
      tenantId,
      userId,
      action: 'payment_plan.created',
      entityType: 'PaymentPlan',
      entityId: plan.id,
      changes: {
        customerId: plan.customerId,
        totalAmount: Number(plan.totalAmount),
        installments: input.installmentsCount,
      },
    });
    if (input.notifyCustomer) await this.notifyCustomer(tenantId, plan);
    this.emitStatus(tenantId, plan, 'active');
    const [dto] = await this.prisma.withTenant((tx) => this.toDtos(tx, [plan], today), tenantId);
    return dto!;
  }

  async cancel(
    tenantId: string,
    userId: string,
    id: string,
    scope: FacilityScope = null,
  ): Promise<PaymentPlanDto> {
    const today = await this.tenantToday(tenantId);
    const plan = await this.prisma.withTenant(async (tx) => {
      const visible = await tx.paymentPlan.findFirst({
        where: { id, ...(scope ? { customer: customerScopeWhere(scope) } : {}) },
        select: { id: true },
      });
      if (!visible) {
        throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
      }
      const res = await tx.paymentPlan.updateMany({
        where: { id, status: 'active' },
        data: { status: 'cancelled', cancelledAt: new Date() },
      });
      if (res.count === 0) {
        throw new BadRequestException({
          code: 'plan_not_active',
          message: 'El plan ya no está activo.',
        });
      }
      return tx.paymentPlan.findUniqueOrThrow({ where: { id }, include: this.include });
    }, tenantId);
    await this.audit.write({
      tenantId,
      userId,
      action: 'payment_plan.cancelled',
      entityType: 'PaymentPlan',
      entityId: id,
      changes: {},
    });
    this.emitStatus(tenantId, plan, 'cancelled');
    const [dto] = await this.prisma.withTenant((tx) => this.toDtos(tx, [plan], today), tenantId);
    return dto!;
  }

  /**
   * Una factura del plan se anula (rectificativa) o se sustituye: el plan ya
   * no cuadra con lo que se debe. Se cancela y se avisa para hacer otro con lo
   * que quede pendiente.
   */
  @OnEvent(DOMAIN_EVENTS.invoice_voided, { async: true, promisify: true })
  async onInvoiceVoided(p: InvoiceVoidedPayload): Promise<void> {
    try {
      const plans = await this.admin.paymentPlan.findMany({
        where: { tenantId: p.tenantId, status: 'active', invoiceIds: { has: p.invoiceId } },
        include: this.include,
      });
      for (const plan of plans) await this.cancelForVoided(plan);
    } catch (err) {
      this.logger.warn(`payment_plan invoice_voided: ${(err as Error).message}`);
    }
  }

  private async cancelForVoided(plan: PlanRow): Promise<void> {
    const res = await this.admin.paymentPlan.updateMany({
      where: { id: plan.id, status: 'active' },
      data: { status: 'cancelled', cancelledAt: new Date() },
    });
    if (res.count === 0) return;
    this.emitStatus(plan.tenantId, plan, 'cancelled');
    await this.notifications
      .create(plan.tenantId, {
        type: 'payment_plan.cancelled',
        title: `Plan de pago cancelado — ${customerName(plan.customer)}`,
        body: 'Se anuló una de sus facturas y el plan ya no cuadra con lo que debe. Si sigue debiendo algo, haz otro plan con lo pendiente.',
        link: `/customers/${plan.customerId}`,
      })
      .catch((err: unknown) =>
        this.logger.warn(`payment_plan.cancelled notify: ${(err as Error).message}`),
      );
  }

  @Cron('0 7 * * *', { name: 'payment-plans.daily', timeZone: 'Europe/Madrid' })
  async cron(): Promise<void> {
    if (!(await claimDailyCronRun(this.admin, 'payment-plans.daily'))) return;
    await this.evaluateAll();
  }

  /** Cierra los planes pagados y rompe los que tienen una cuota fuera de plazo. */
  async evaluateAll(now = new Date()): Promise<{ completed: number; broken: number }> {
    let completed = 0;
    let broken = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'planes de pago',
        page: (after, take) =>
          this.admin.paymentPlan.findMany({
            where: { ...afterId(after), status: 'active' },
            include: { ...this.include, tenant: { select: { timezone: true } } },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (plan) => {
        const today = todayInTimezone(plan.tenant.timezone ?? 'Europe/Madrid', now)
          .toISOString()
          .slice(0, 10);
        const invoices = await this.admin.invoice.findMany({
          where: { id: { in: plan.invoiceIds } },
          select: { status: true, amountPaid: true },
        });
        const paidCents =
          invoices.reduce((s, i) => s + toCents(i.amountPaid), 0) - toCents(plan.paidAtStart);
        const stillOpen = invoices.some((i) =>
          (OPEN_STATUSES as readonly string[]).includes(i.status),
        );
        const allPaid = invoices.every((i) => i.status === 'paid');
        if (allPaid || paidCents >= toCents(plan.totalAmount)) {
          const done = await this.admin.paymentPlan.updateMany({
            where: { id: plan.id, status: 'active' },
            data: { status: 'completed', completedAt: now },
          });
          if (done.count > 0) this.emitStatus(plan.tenantId, plan, 'completed');
          completed++;
          return;
        }
        // Alguna factura se anuló o sustituyó (y no se cobró): el plan ya no cuadra.
        if (!stillOpen || invoices.length < plan.invoiceIds.length) {
          await this.cancelForVoided(plan);
          return;
        }
        const alloc = allocateInstallments(
          plan.installments as Installment[],
          Math.max(0, paidCents) / 100,
          today,
          plan.graceDays,
        );
        if (alloc.some((a) => a.status === 'late')) {
          const res = await this.admin.paymentPlan.updateMany({
            where: { id: plan.id, status: 'active' },
            data: { status: 'broken', brokenAt: now },
          });
          if (res.count === 0) return;
          broken++;
          // Con un expediente en pausa por este plan, avisa el expediente.
          const cases = await this.admin.delinquencyCase.count({
            where: { tenantId: plan.tenantId, paymentPlanId: plan.id, pausedAt: { not: null } },
          });
          this.emitStatus(plan.tenantId, plan, 'broken');
          if (cases > 0) return;
          const debt = await this.admin.invoice.findMany({
            where: { tenantId: plan.tenantId, id: { in: plan.invoiceIds } },
            select: {
              facilityId: true,
              contract: { select: { unit: { select: { facilityId: true } } } },
            },
          });
          const facilityIds = [
            ...new Set(
              debt
                .map((i) => i.contract?.unit.facilityId ?? i.facilityId)
                .filter((id): id is string => !!id),
            ),
          ];
          await this.notifications
            .createForFacilities(plan.tenantId, facilityIds, {
              type: 'payment_plan.broken',
              title: `Plan de pago incumplido — ${customerName(plan.customer)}`,
              body: 'Una cuota lleva más días sin pagarse de los acordados. El escalado de impagos sigue su curso.',
              link: `/customers/${plan.customerId}`,
            })
            .catch((err: unknown) =>
              this.logger.warn(`payment_plan.broken notify: ${(err as Error).message}`),
            );
        }
      },
    );
    return { completed, broken };
  }

  private readonly include = {
    customer: {
      select: { firstName: true, lastName: true, companyName: true, customerType: true },
    },
    createdBy: { select: { fullName: true } },
  } as const;

  private async toDtos(
    tx: Prisma.TransactionClient,
    rows: PlanRow[],
    today: string,
  ): Promise<PaymentPlanDto[]> {
    const ids = [...new Set(rows.flatMap((r) => r.invoiceIds))];
    const invoices = ids.length
      ? await tx.invoice.findMany({
          where: { id: { in: ids } },
          select: { id: true, invoiceNumber: true, amountPaid: true },
        })
      : [];
    const byId = new Map(invoices.map((i) => [i.id, i]));
    return rows.map((r) => {
      const mine = r.invoiceIds.map((id) => byId.get(id)).filter((i) => !!i);
      const paidCents = Math.max(
        0,
        mine.reduce((s, i) => s + toCents(i.amountPaid), 0) - toCents(r.paidAtStart),
      );
      return {
        id: r.id,
        customerId: r.customerId,
        customerName: customerName(r.customer),
        status: r.status as PaymentPlanStatus,
        invoiceIds: r.invoiceIds,
        invoiceNumbers: mine.map((i) => i.invoiceNumber),
        totalAmount: Number(r.totalAmount),
        paidSoFar: paidCents / 100,
        installments: allocateInstallments(
          r.installments as Installment[],
          paidCents / 100,
          today,
          r.graceDays,
        ),
        graceDays: r.graceDays,
        notes: r.notes,
        createdByName: r.createdBy?.fullName ?? null,
        createdAt: r.createdAt.toISOString(),
        completedAt: r.completedAt?.toISOString() ?? null,
        brokenAt: r.brokenAt?.toISOString() ?? null,
        cancelledAt: r.cancelledAt?.toISOString() ?? null,
      };
    });
  }

  private async notifyCustomer(tenantId: string, plan: PlanRow): Promise<void> {
    try {
      const c = await this.admin.customer.findUnique({
        where: { id: plan.customerId },
        select: { email: true, firstName: true, companyName: true, customerType: true },
      });
      if (!c?.email) return;
      const name = c.customerType === 'business' ? (c.companyName ?? '') : (c.firstName ?? '');
      const lines = (plan.installments as Installment[])
        .map(
          (i, k) =>
            `${k + 1}. ${formatDateLong(new Date(`${i.dueDate}T12:00:00Z`))}: ${formatEur(i.amount)}`,
        )
        .join('\n');
      await this.communications.enqueue({
        tenantId,
        channel: 'email',
        recipient: c.email,
        customerId: plan.customerId,
        source: 'payment_plan.created',
        subject: 'Tu plan de pago',
        bodyText: `Hola${name ? ` ${name}` : ''}:\n\nHemos acordado que pagues ${formatEur(Number(plan.totalAmount))} en estas cuotas:\n\n${lines}\n\nPuedes pagar cada cuota desde tu área de clientes (con tarjeta o Bizum, si el negocio los acepta), por transferencia o como lo hagas habitualmente. Mientras vayas al día, no recibirás más avisos de impago de estas facturas.\n\nGracias.`,
      });
    } catch (err) {
      this.logger.warn(`payment_plan notify customer: ${(err as Error).message}`);
    }
  }
}
