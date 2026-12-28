import { Injectable, NotFoundException } from '@nestjs/common';

import { customerScopeWhere } from '../../common/customer-scope';
import {
  invoiceFacilityWhere,
  optionalFacilityWhere,
  resolveFacilityFilter,
} from '../../common/facility-scope';
import { formatEur, todayInTimezone, zonedDayStart } from '../../common/format';
import { findUnbilledPeriods, monthName } from '../../common/recurring-billing';
import { CASH_METHOD_WHERE } from '../analytics/business-metrics';
import { cashEntries } from '../analytics/cash-flow';
import { CollectionsExtrasService } from '../collections/collections-extras.service';
import { CollectionsOpsService } from '../collections-ops/collections-ops.service';
import { PaymentPlansService } from '../collections-ops/payment-plans.service';
import { PrismaService } from '../database/prisma.service';
import { InventoryService } from '../inventory/inventory.service';

import type { FacilityScope } from '../../common/facility-scope';
import type { Prisma } from '@storageos/database';
import type {
  CreateTenantTodaySnoozeInput,
  Permission,
  TodayAttentionItemDto,
  TodayAttentionSectionDto,
  TodayDebtDto,
  TodayDoneDto,
  TodayExtrasDto,
  TenantTodaySnoozeDto,
  TenantTodaySnoozeKind,
  TodayTomorrowItemDto,
  TodayWeekItemDto,
} from '@storageos/shared';

const DAY = 86_400_000;
const TAKE = 8;
const TAKE_WEEK = 60;
const TAKE_DEBTS = 10;
const TX_TIMEOUT_MS = 20_000;

const METHOD_LABELS: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  sepa_debit: 'Domiciliación',
  bank_transfer: 'Transferencia',
  bizum: 'Bizum',
  deposit: 'Fianza aplicada',
  other: 'Otros',
};

interface PersonName {
  customerType?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
}

function personName(c: PersonName | null | undefined): string {
  if (!c) return 'Sin nombre';
  if (c.customerType === 'business' && c.companyName) return c.companyName;
  const full = `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim();
  return full || c.companyName || 'Sin nombre';
}

export interface TodayExtrasOptions {
  facilityId?: string | undefined;
  facilityScope?: string[] | null;
  userId?: string | null;
  mine?: boolean;
  permissions: readonly Permission[];
}

/**
 * Lo que completa la bandeja de «Hoy»: avisos que no tenían sitio, la deuda por
 * inquilino, mañana, la semana y lo hecho hoy. Va aparte para que la bandeja
 * principal no tenga que esperar a estas consultas.
 */
@Injectable()
export class TodayExtrasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly collections: CollectionsOpsService,
    private readonly plans: PaymentPlansService,
    private readonly cases: CollectionsExtrasService,
  ) {}

  async snooze(
    tenantId: string,
    userId: string,
    input: CreateTenantTodaySnoozeInput,
  ): Promise<TenantTodaySnoozeDto> {
    const until = new Date(Date.now() + input.days * DAY);
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.todaySnooze.upsert({
          where: {
            tenantId_kind_refId: { tenantId, kind: input.kind, refId: input.refId },
          },
          create: {
            tenantId,
            kind: input.kind,
            refId: input.refId,
            label: input.label ?? null,
            until,
            createdByUserId: userId,
          },
          update: {
            until,
            createdByUserId: userId,
            ...(input.label ? { label: input.label } : {}),
          },
        }),
      tenantId,
    );
    return this.snoozeDto(row);
  }

  async unsnooze(tenantId: string, id: string): Promise<void> {
    const res = await this.prisma.withTenant(
      (tx) => tx.todaySnooze.deleteMany({ where: { id } }),
      tenantId,
    );
    if (res.count === 0) {
      throw new NotFoundException({ code: 'snooze_not_found', message: 'Aviso no encontrado' });
    }
  }

  private snoozeDto(row: {
    id: string;
    kind: string;
    refId: string;
    label: string | null;
    until: Date;
  }): TenantTodaySnoozeDto {
    return {
      id: row.id,
      kind: row.kind as TenantTodaySnoozeKind,
      refId: row.refId,
      label: row.label,
      until: row.until.toISOString(),
    };
  }

  async extras(tenantId: string, options: TodayExtrasOptions): Promise<TodayExtrasDto> {
    const { facilityId, userId = null, mine = false, permissions } = options;
    const scope = options.facilityScope ?? null;
    const can = (p: Permission) => permissions.includes(p);
    const now = new Date();
    const tenant = await this.prisma.withTenant(
      (tx) => tx.tenant.findFirst({ where: { id: tenantId }, select: { timezone: true } }),
      tenantId,
    );
    const timezone = tenant?.timezone ?? 'Europe/Madrid';
    const today = todayInTimezone(timezone, now);
    const tomorrow = new Date(today.getTime() + DAY);
    const weekEnd = new Date(today.getTime() + 8 * DAY);
    const dayStart = zonedDayStart(today.toISOString().slice(0, 10), timezone);

    const ids = resolveFacilityFilter(scope, facilityId);
    const fac = ids === null ? { in: [] as string[] } : ids ? { in: ids } : undefined;
    const facUnit: Prisma.ContractWhereInput = fac ? { unit: { is: { facilityId: fac } } } : {};
    const facOwn = (optionalFacilityWhere(scope, facilityId) ?? {
      facilityId: { in: [] },
    }) as object;
    const invWhere = (invoiceFacilityWhere(scope, facilityId) ?? {
      id: { in: [] },
    }) as Prisma.InvoiceWhereInput;
    const me = mine && userId ? userId : null;

    const data = await this.prisma.withTenant(
      async (tx) => {
        const snoozes = await tx.todaySnooze.findMany({
          where: { until: { gt: now } },
          orderBy: { until: 'asc' },
        });
        const isSnoozed = (kind: TenantTodaySnoozeKind, refId: string) =>
          snoozes.some((s) => s.kind === kind && s.refId === refId);
        const section = (items: TodayAttentionItemDto[]): TodayAttentionSectionDto => {
          const live = items.filter((i) => !isSnoozed(i.kind, i.refId));
          return { count: live.length, items: live.slice(0, TAKE) };
        };
        const none = section([]);
        const week = await this.week(tx, { today, tomorrow, weekEnd, me, facUnit, facOwn, can });
        const done = await this.done(tx, {
          dayStart,
          today,
          me,
          invWhere,
          facilityId: facilityId ?? null,
          facUnit,
          can,
        });
        const snoozed = snoozes.map((s) => this.snoozeDto(s));
        // «Lo mío» es lo asignado a la persona: los avisos generales no entran.
        if (me) {
          return {
            unitRequests: none,
            waitlistMatches: none,
            draftsAttention: none,
            reservationsConfirmed: none,
            paymentProblems: none,
            chatsWaiting: none,
            tomorrow: [] as TodayTomorrowItemDto[],
            week,
            done,
            snoozed,
            isSnoozed,
            section,
          };
        }

        const [unitRequests, waitlist, drafts, reservations, problems, chats, tomorrowItems] =
          await Promise.all([
            can('contracts:read') ? this.unitRequests(tx, facOwn) : [],
            can('reservations:read') ? this.waitlist(tx, fac) : [],
            can('contracts:read') ? this.drafts(tx, tomorrow, now, facUnit) : [],
            can('reservations:read')
              ? this.reservations(tx, now, new Date(now.getTime() + 3 * DAY), facUnit)
              : [],
            can('payments:read') ? this.paymentProblems(tx, dayStart, invWhere) : [],
            this.chats(tx, can, scope),
            can('contracts:read') ? this.tomorrow(tx, tomorrow, facUnit) : [],
          ]);

        return {
          unitRequests: section(unitRequests),
          waitlistMatches: section(waitlist),
          draftsAttention: section(drafts),
          reservationsConfirmed: section(reservations),
          paymentProblems: section(problems),
          chatsWaiting: section(chats),
          tomorrow: tomorrowItems,
          week,
          done,
          snoozed,
          isSnoozed,
          section,
        };
      },
      tenantId,
      { timeout: TX_TIMEOUT_MS },
    );

    const { isSnoozed, section, ...rest } = data;
    const allowed = can('payments:read') && !me;
    const [plansLate, inventoryIssues, debts, cashUnclosed, collectionsAlerts, unbilledPeriods] =
      await Promise.all([
        allowed ? this.plansLate(tenantId, scope, facilityId, today) : [],
        !me && can('units:read') ? this.inventoryItems(tenantId, scope, facilityId) : [],
        allowed
          ? this.debts(tenantId, scope, facilityId, (id) => isSnoozed('customer_debt', id))
          : { count: 0, totalAmount: 0, rows: [] as TodayDebtDto[] },
        allowed ? this.cashUnclosed(tenantId, scope, facilityId, today, timezone) : [],
        !me && can('collections:read')
          ? this.cases.todayItems(tenantId, scope, facilityId).catch(() => [])
          : [],
        !me && can('invoices:read') ? this.unbilledPeriods(tenantId, today, fac) : [],
      ]);
    const lateSection = section(plansLate);
    const inventorySection = section(inventoryIssues);

    return {
      ...rest,
      plansLate: lateSection,
      inventoryIssues: inventorySection,
      cashUnclosed: section(cashUnclosed),
      collectionsAlerts: section(collectionsAlerts),
      unbilledPeriods: section(unbilledPeriods),
      debts,
      urgentCount:
        rest.chatsWaiting.count +
        rest.paymentProblems.count +
        rest.draftsAttention.count +
        lateSection.count,
    };
  }

  /**
   * Contratos con un mes ya pasado sin factura (alta con fecha atrasada, firma
   * del último día…). No se facturan solos: se generan en «Cierre del mes».
   */
  private async unbilledPeriods(
    tenantId: string,
    today: Date,
    fac: { in: string[] } | undefined,
  ): Promise<TodayAttentionItemDto[]> {
    const periods = await this.prisma.withTenant(
      (tx) => findUnbilledPeriods(tx, tenantId, today, fac ? { facilityId: fac } : undefined),
      tenantId,
    );
    const byContract = new Map<string, typeof periods>();
    for (const p of periods) {
      byContract.set(p.contractId, [...(byContract.get(p.contractId) ?? []), p]);
    }
    return [...byContract.values()].map((rows) => ({
      kind: 'unbilled_period',
      refId: rows[0]!.contractId,
      label: personName(rows[0]!.customer),
      detail: `${rows[0]!.unitCode} · ${rows.map((r) => monthName(r.month)).join(' y ')}`,
      date: rows[0]!.from.toISOString(),
      href: `/invoices/month-close?month=${rows[0]!.month}`,
    }));
  }

  private async unitRequests(
    tx: Prisma.TransactionClient,
    facOwn: object,
  ): Promise<TodayAttentionItemDto[]> {
    const rows = await tx.unitRequest.findMany({
      where: { status: 'pending', ...facOwn },
      orderBy: { createdAt: 'asc' },
      take: 50,
      include: {
        customer: {
          select: {
            id: true,
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
            phone: true,
          },
        },
        facility: { select: { name: true } },
      },
    });
    return rows.map((r) => ({
      kind: 'unit_request',
      refId: r.id,
      label: personName(r.customer),
      detail: r.facility?.name ?? null,
      date: r.createdAt.toISOString(),
      href: '/unit-requests',
      phone: r.customer.phone,
    }));
  }

  /** Personas en cola con un trastero de su tamaño libre ahora mismo. */
  private async waitlist(
    tx: Prisma.TransactionClient,
    fac: { in: string[] } | undefined,
  ): Promise<TodayAttentionItemDto[]> {
    const facilityFilter = fac ? { facilityId: fac } : {};
    const [entries, free] = await Promise.all([
      tx.waitlistEntry.findMany({
        where: { status: 'waiting', ...facilityFilter },
        orderBy: { createdAt: 'asc' },
        take: 200,
        include: { unitType: { select: { name: true } } },
      }),
      tx.unit.groupBy({
        by: ['facilityId', 'unitTypeId'],
        where: { status: 'available', ...facilityFilter },
        _count: { id: true },
      }),
    ]);
    const freeLeft = new Map<string, number>(
      free.map((f) => [`${f.facilityId}:${f.unitTypeId}`, f._count.id]),
    );
    const items: TodayAttentionItemDto[] = [];
    for (const e of entries) {
      const key = `${e.facilityId}:${e.unitTypeId}`;
      const left = freeLeft.get(key) ?? 0;
      if (left <= 0) continue;
      // Uno por trastero libre, por orden de llegada.
      freeLeft.set(key, left - 1);
      items.push({
        kind: 'waitlist',
        refId: e.id,
        label: e.contactName,
        detail: e.unitType.name,
        date: e.createdAt.toISOString(),
        href: '/waitlist',
        phone: e.contactPhone,
      });
    }
    return items;
  }

  /** Borradores que ya deberían estar firmados: empiezan hoy o su enlace caducó. */
  private async drafts(
    tx: Prisma.TransactionClient,
    tomorrow: Date,
    now: Date,
    facUnit: Prisma.ContractWhereInput,
  ): Promise<TodayAttentionItemDto[]> {
    const rows = await tx.contract.findMany({
      where: {
        status: 'draft',
        deletedAt: null,
        signedAt: null,
        preOpening: false,
        ...facUnit,
        OR: [
          { startDate: { lt: tomorrow } },
          { signingTokenHash: { not: null }, signingTokenExpiresAt: { lt: now } },
        ],
      },
      orderBy: { startDate: 'asc' },
      take: 50,
      include: {
        customer: {
          select: {
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
            phone: true,
          },
        },
        unit: { select: { code: true } },
      },
    });
    return rows.map((c) => {
      const expired = !!c.signingTokenExpiresAt && c.signingTokenExpiresAt < now;
      return {
        kind: 'draft',
        refId: c.id,
        label: personName(c.customer),
        detail: `${c.unit.code} · ${expired ? 'enlace caducado' : 'empieza sin firmar'}`,
        date: c.startDate.toISOString(),
        href: `/contracts/${c.id}?tab=signing`,
        phone: c.customer.phone,
      };
    });
  }

  private async reservations(
    tx: Prisma.TransactionClient,
    now: Date,
    limit: Date,
    facUnit: Prisma.ContractWhereInput,
  ): Promise<TodayAttentionItemDto[]> {
    const rows = await tx.reservation.findMany({
      where: {
        status: 'confirmed',
        validUntil: { gte: now, lte: limit },
        ...(facUnit as Prisma.ReservationWhereInput),
      },
      orderBy: { validUntil: 'asc' },
      take: 50,
      include: {
        customer: {
          select: {
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
            phone: true,
          },
        },
        unit: { select: { code: true } },
      },
    });
    return rows.map((r) => ({
      kind: 'reservation',
      refId: r.id,
      label: r.customer ? personName(r.customer) : 'Reserva',
      detail: r.unit?.code ?? null,
      date: r.validUntil.toISOString(),
      href: '/reservations?status=confirmed',
      phone: r.customer?.phone ?? null,
    }));
  }

  /** Cobros rechazados y recibos devueltos de hoy. */
  private async paymentProblems(
    tx: Prisma.TransactionClient,
    dayStart: Date,
    invWhere: Prisma.InvoiceWhereInput,
  ): Promise<TodayAttentionItemDto[]> {
    const rows = await tx.payment.findMany({
      where: {
        invoice: invWhere,
        status: 'failed',
        OR: [{ returnedAt: { gte: dayStart } }, { returnedAt: null, updatedAt: { gte: dayStart } }],
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            customer: {
              select: {
                customerType: true,
                firstName: true,
                lastName: true,
                companyName: true,
                phone: true,
              },
            },
          },
        },
      },
    });
    return rows.flatMap((p) => {
      if (!p.invoice) return [];
      return [
        {
          kind: 'payment' as const,
          refId: p.id,
          label: personName(p.invoice.customer),
          detail: `${p.returnedAt ? 'Recibo devuelto' : 'Cobro rechazado'} · ${formatEur(Number(p.amount))}`,
          date: (p.returnedAt ?? p.updatedAt).toISOString(),
          href: `/invoices/${p.invoice.id}`,
          phone: p.invoice.customer?.phone ?? null,
        },
      ];
    });
  }

  /** Conversaciones que esperan a una persona del equipo. */
  private async chats(
    tx: Prisma.TransactionClient,
    can: (permission: Permission) => boolean,
    scope: FacilityScope,
  ): Promise<TodayAttentionItemDto[]> {
    const comms = can('communications:read');
    const [web, whatsapp, customers] = await Promise.all([
      comms
        ? tx.webChatConversation.findMany({
            where: { mode: 'human', staffUnread: { gt: 0 } },
            orderBy: { lastMessageAt: 'asc' },
            take: 25,
          })
        : [],
      comms
        ? tx.whatsappConversation.findMany({
            where: { assistantEnabled: false, unreadCount: { gt: 0 } },
            orderBy: { lastMessageAt: 'asc' },
            take: 25,
          })
        : [],
      can('customers:read')
        ? tx.customerConversation.findMany({
            where: {
              status: 'pending',
              updatedAt: { gte: new Date(Date.now() - 14 * DAY) },
              customer: { deletedAt: null, ...customerScopeWhere(scope) },
            },
            include: {
              customer: {
                select: { customerType: true, firstName: true, lastName: true, companyName: true },
              },
            },
            orderBy: { updatedAt: 'asc' },
            take: 25,
          })
        : [],
    ]);
    return [
      ...customers.map(
        (c): TodayAttentionItemDto => ({
          kind: 'chat',
          refId: c.customerId,
          label:
            c.customer.customerType === 'business'
              ? (c.customer.companyName ?? 'Empresa')
              : [c.customer.firstName, c.customer.lastName].filter(Boolean).join(' ') ||
                'Inquilino',
          detail: 'Mensaje sin contestar',
          date: c.updatedAt.toISOString(),
          href: `/messages?c=${c.customerId}`,
        }),
      ),
      ...web.map(
        (c): TodayAttentionItemDto => ({
          kind: 'chat',
          refId: c.id,
          label: 'Chat de la web',
          detail: c.handoffSummary?.slice(0, 80) ?? null,
          date: c.lastMessageAt.toISOString(),
          href: '/marketing/web-chat',
        }),
      ),
      ...whatsapp.map(
        (c): TodayAttentionItemDto => ({
          kind: 'chat',
          refId: c.id,
          label: c.contactName ?? 'WhatsApp',
          detail: c.lastMessagePreview?.slice(0, 80) ?? null,
          date: c.lastMessageAt.toISOString(),
          href: '/whatsapp',
        }),
      ),
    ];
  }

  private async tomorrow(
    tx: Prisma.TransactionClient,
    tomorrow: Date,
    facUnit: Prisma.ContractWhereInput,
  ): Promise<TodayTomorrowItemDto[]> {
    const customer = {
      select: {
        customerType: true,
        firstName: true,
        lastName: true,
        companyName: true,
        phone: true,
        credentials: { where: { status: 'active' }, select: { id: true }, take: 1 },
      },
    } as const;
    const [entering, leaving, devices] = await Promise.all([
      tx.contract.findMany({
        where: {
          status: { in: ['draft', 'active', 'ending'] },
          deletedAt: null,
          startDate: tomorrow,
          preOpening: false,
          ...facUnit,
        },
        take: 50,
        include: {
          customer,
          unit: { select: { code: true } },
          invoices: {
            // También el primer pago de una reserva (su factura se emite al cobrarse).
            where: {
              deletedAt: null,
              OR: [
                { status: { in: ['issued', 'overdue'] } },
                { status: 'draft', issueOnPayment: true, advanceExpiresAt: null },
              ],
            },
            select: { kind: true },
          },
        },
      }),
      tx.contract.findMany({
        where: {
          status: { in: ['active', 'ending'] },
          deletedAt: null,
          endDate: tomorrow,
          OR: [{ status: 'ending' }, { autoRenew: false }],
          ...facUnit,
        },
        take: 50,
        include: { customer, unit: { select: { code: true } } },
      }),
      tx.accessDevice.count(),
    ]);
    const photos = leaving.length
      ? await tx.contractInspectionPhoto.groupBy({
          by: ['contractId'],
          where: { contractId: { in: leaving.map((c) => c.id) }, kind: 'checkout' },
        })
      : [];
    const withPhotos = new Set(photos.map((p) => p.contractId));
    return [
      ...entering.map((c): TodayTomorrowItemDto => {
        const missing: string[] = [];
        if (c.status === 'draft') missing.push('Firma');
        if (c.invoices.some((i) => i.kind === 'invoice')) missing.push('Primer pago');
        if (c.invoices.some((i) => i.kind === 'deposit_receipt')) missing.push('Fianza');
        if (devices > 0 && c.customer.credentials.length === 0) missing.push('Acceso');
        return {
          id: c.id,
          kind: 'in',
          label: personName(c.customer),
          detail: c.unit.code,
          phone: c.customer.phone,
          missing,
        };
      }),
      ...leaving.map((c): TodayTomorrowItemDto => {
        const missing: string[] = [];
        if (!withPhotos.has(c.id)) missing.push('Fotos de salida');
        if (c.depositStatus === 'held') missing.push('Liquidar la fianza');
        return {
          id: c.id,
          kind: 'out',
          label: personName(c.customer),
          detail: c.unit.code,
          phone: c.customer.phone,
          missing,
        };
      }),
    ];
  }

  private async week(
    tx: Prisma.TransactionClient,
    args: {
      today: Date;
      tomorrow: Date;
      weekEnd: Date;
      me: string | null;
      facUnit: Prisma.ContractWhereInput;
      facOwn: object;
      can: (p: Permission) => boolean;
    },
  ): Promise<TodayWeekItemDto[]> {
    const { tomorrow, weekEnd, me, facUnit, facOwn, can } = args;
    const range = { gte: tomorrow, lt: weekEnd };
    const [tasks, followups, leadFollowups, moveIns, moveOuts, reminders] = await Promise.all([
      can('tasks:read')
        ? tx.task.findMany({
            where: {
              status: { in: ['open', 'in_progress'] },
              deletedAt: null,
              dueDate: range,
              ...(me ? { assignedToUserId: me } : {}),
              ...facOwn,
            },
            take: TAKE_WEEK,
            select: { id: true, title: true, dueDate: true },
          })
        : [],
      can('customers:read')
        ? tx.customerFollowup.findMany({
            where: {
              status: 'pending',
              dueDate: range,
              ...(me ? { createdByUserId: me } : {}),
            },
            take: TAKE_WEEK,
            include: {
              customer: {
                select: { customerType: true, firstName: true, lastName: true, companyName: true },
              },
            },
          })
        : [],
      can('leads:read')
        ? tx.leadFollowup.findMany({
            where: {
              status: 'pending',
              dueDate: range,
              lead: { deletedAt: null, ...(me ? { assignedToUserId: me } : {}) },
            },
            take: TAKE_WEEK,
            include: { lead: { select: { firstName: true, lastName: true, companyName: true } } },
          })
        : [],
      me
        ? []
        : tx.contract.findMany({
            where: {
              status: { in: ['active', 'ending'] },
              deletedAt: null,
              startDate: range,
              preOpening: false,
              ...facUnit,
            },
            take: TAKE_WEEK,
            include: {
              customer: {
                select: { customerType: true, firstName: true, lastName: true, companyName: true },
              },
              unit: { select: { code: true } },
            },
          }),
      me
        ? []
        : tx.contract.findMany({
            where: {
              status: { in: ['active', 'ending'] },
              deletedAt: null,
              endDate: range,
              OR: [{ status: 'ending' }, { autoRenew: false }],
              ...facUnit,
            },
            take: TAKE_WEEK,
            include: {
              customer: {
                select: { customerType: true, firstName: true, lastName: true, companyName: true },
              },
              unit: { select: { code: true } },
            },
          }),
      !me && can('reminders:read')
        ? tx.businessReminder.findMany({
            where: { status: 'active', dueDate: range },
            take: TAKE_WEEK,
            select: { id: true, title: true, dueDate: true },
          })
        : [],
    ]);
    const items: TodayWeekItemDto[] = [
      ...tasks.map(
        (t): TodayWeekItemDto => ({
          id: t.id,
          kind: 'task',
          label: t.title,
          detail: null,
          date: t.dueDate!.toISOString(),
          href: `/tasks?task=${t.id}`,
        }),
      ),
      ...followups.map(
        (f): TodayWeekItemDto => ({
          id: f.id,
          kind: 'followup',
          label: f.title,
          detail: personName(f.customer),
          date: f.dueDate.toISOString(),
          href: `/customers/${f.customerId}`,
        }),
      ),
      ...leadFollowups.map(
        (f): TodayWeekItemDto => ({
          id: f.id,
          kind: 'lead_followup',
          label: f.title,
          detail: personName(f.lead),
          date: f.dueDate.toISOString(),
          href: `/leads?lead=${f.leadId}`,
        }),
      ),
      ...moveIns.map(
        (c): TodayWeekItemDto => ({
          id: c.id,
          kind: 'move_in',
          label: personName(c.customer),
          detail: c.unit.code,
          date: c.startDate.toISOString(),
          href: `/contracts/${c.id}`,
        }),
      ),
      ...moveOuts.map(
        (c): TodayWeekItemDto => ({
          id: c.id,
          kind: 'move_out',
          label: personName(c.customer),
          detail: c.unit.code,
          date: c.endDate!.toISOString(),
          href: `/contracts/${c.id}`,
        }),
      ),
      ...reminders.map(
        (r): TodayWeekItemDto => ({
          id: r.id,
          kind: 'reminder',
          label: r.title,
          detail: null,
          date: r.dueDate.toISOString(),
          href: `/reminders?reminder=${r.id}`,
        }),
      ),
    ];
    return items.sort((a, b) => a.date.localeCompare(b.date)).slice(0, TAKE_WEEK);
  }

  private async done(
    tx: Prisma.TransactionClient,
    args: {
      dayStart: Date;
      today: Date;
      me: string | null;
      invWhere: Prisma.InvoiceWhereInput;
      facilityId: string | null;
      facUnit: Prisma.ContractWhereInput;
      can: (p: Permission) => boolean;
    },
  ): Promise<TodayDoneDto> {
    const { dayStart, today, me, invWhere, facilityId, facUnit, can } = args;
    const since = { gte: dayStart };
    const money = can('payments:read') && !me;
    const [tasks, followups, leadFollowups, signed, contacted, payments, closure] =
      await Promise.all([
        tx.task.count({
          where: {
            status: 'done',
            deletedAt: null,
            completedAt: since,
            ...(me ? { assignedToUserId: me } : {}),
          },
        }),
        tx.customerFollowup.count({
          where: {
            status: 'done',
            completedAt: since,
            ...(me ? { createdByUserId: me } : {}),
          },
        }),
        tx.leadFollowup.count({ where: { status: 'done', completedAt: since } }),
        me ? 0 : tx.contract.count({ where: { signedAt: since, deletedAt: null, ...facUnit } }),
        tx.lead.count({
          where: {
            contactedAt: since,
            deletedAt: null,
            ...(me ? { assignedToUserId: me } : {}),
          },
        }),
        money
          ? cashEntries(tx, {
              from: since.gte,
              to: new Date(Date.now() + DAY),
              // La fianza aplicada no es dinero cobrado hoy.
              where: { invoice: invWhere, methodType: CASH_METHOD_WHERE },
              select: { methodType: true },
            })
          : [],
        money
          ? tx.cashClosure.findFirst({
              where: { closureDate: today, facilityId, reopenedAt: null },
              select: { id: true },
            })
          : null,
      ]);
    // Neto por forma de pago: lo devuelto hoy resta (como en la caja).
    const byMethod = new Map<string, { cents: number; count: number }>();
    for (const e of payments) {
      const method = e.payment.methodType ?? 'other';
      const acc = byMethod.get(method) ?? { cents: 0, count: 0 };
      acc.cents += e.cents;
      if (e.kind === 'collected') acc.count += 1;
      byMethod.set(method, acc);
    }
    const rows = [...byMethod].map(([method, acc]) => ({
      method,
      label: METHOD_LABELS[method] ?? 'Otros',
      amount: acc.cents / 100,
      count: acc.count,
    }));
    return {
      tasks,
      followups: followups + leadFollowups,
      contractsSigned: signed,
      leadsContacted: contacted,
      payments: rows,
      collected: Math.round(rows.reduce((n, r) => n + r.amount, 0) * 100) / 100,
      cashClosed: !!closure,
    };
  }

  private async plansLate(
    tenantId: string,
    scope: string[] | null,
    facilityId: string | undefined,
    today: Date,
  ): Promise<TodayAttentionItemDto[]> {
    const plans = await this.plans.list(tenantId, { status: 'active' });
    const late = plans.filter((p) => p.installments.some((i) => i.status === 'late'));
    if (late.length === 0) return [];
    const invWhere = invoiceFacilityWhere(scope, facilityId);
    if (!invWhere) return [];
    const visible = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findMany({
          where: {
            AND: [{ id: { in: late.flatMap((p) => p.invoiceIds) } }, invWhere],
          },
          select: { id: true },
        }),
      tenantId,
    );
    const ids = new Set(visible.map((v) => v.id));
    const day = today.toISOString().slice(0, 10);
    return late
      .filter((p) => p.invoiceIds.some((id) => ids.has(id)))
      .map((p) => {
        const due = p.installments.find((i) => i.status === 'late')!;
        return {
          kind: 'plan',
          refId: p.id,
          label: p.customerName,
          detail: `Cuota de ${formatEur(due.amount - due.paid)} sin pagar`,
          date: due.dueDate <= day ? due.dueDate : null,
          href: `/customers/${p.customerId}`,
        };
      });
  }

  /**
   * Cajas de los 7 días anteriores con efectivo (cobros, devoluciones o
   * movimientos) y sin cerrar. Solo las cajas que el negocio cierra (las que
   * tienen algún cierre en los últimos 60 días): quien no usa el cierre de caja
   * no recibe el aviso.
   */
  private async cashUnclosed(
    tenantId: string,
    scope: string[] | null,
    facilityId: string | undefined,
    today: Date,
    tz: string,
  ): Promise<TodayAttentionItemDto[]> {
    const dayOf = (d: Date) => d.toISOString().slice(0, 10);
    const from = new Date(today.getTime() - 7 * DAY);
    return this.prisma.withTenant(async (tx) => {
      const used = await tx.cashClosure.findMany({
        where: { closureDate: { gte: new Date(today.getTime() - 60 * DAY) } },
        select: { facilityId: true },
        distinct: ['facilityId'],
      });
      let cajas = used.map((u) => u.facilityId);
      if (scope) cajas = cajas.filter((f) => f !== null && scope.includes(f));
      if (facilityId) cajas = cajas.filter((f) => f === facilityId);
      if (cajas.length === 0) return [];

      const gte = zonedDayStart(dayOf(from), tz);
      const lt = zonedDayStart(dayOf(today), tz);
      const invoiceFacility = {
        select: {
          facilityId: true,
          contract: { select: { unit: { select: { facilityId: true } } } },
          productSale: { select: { facilityId: true } },
        },
      } as const;
      const [payments, refunds, movements, closures, facilities] = await Promise.all([
        tx.payment.findMany({
          where: {
            paidAt: { gte, lt },
            methodType: 'cash',
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
          },
          select: { paidAt: true, invoice: invoiceFacility },
        }),
        tx.invoiceRefund.findMany({
          where: { createdAt: { gte, lt }, method: 'cash' },
          select: { createdAt: true, invoice: invoiceFacility },
        }),
        tx.cashMovement.findMany({
          where: { movementDate: { gte: from, lt: today } },
          select: { movementDate: true, facilityId: true },
        }),
        tx.cashClosure.findMany({
          where: { closureDate: { gte: from, lt: today }, reopenedAt: null },
          select: { closureDate: true, facilityId: true },
        }),
        tx.facility.findMany({
          where: { id: { in: cajas.filter((f): f is string => !!f) } },
          select: { id: true, name: true },
        }),
      ]);

      type Inv = {
        facilityId: string | null;
        contract: { unit: { facilityId: string } | null } | null;
        productSale: { facilityId: string } | null;
      } | null;
      const facOf = (i: Inv) =>
        i?.contract?.unit?.facilityId ?? i?.productSale?.facilityId ?? i?.facilityId ?? null;
      // Día y local de cada movimiento de efectivo.
      const activity: { day: string; facility: string | null }[] = [
        ...payments.map((p) => ({
          day: dayOf(todayInTimezone(tz, p.paidAt!)),
          facility: facOf(p.invoice),
        })),
        ...refunds.map((r) => ({
          day: dayOf(todayInTimezone(tz, r.createdAt)),
          facility: facOf(r.invoice),
        })),
        ...movements.map((m) => ({ day: dayOf(m.movementDate), facility: m.facilityId })),
      ];
      const closed = new Set(
        closures.map((c) => `${c.facilityId ?? 'global'}|${dayOf(c.closureDate)}`),
      );
      const names = new Map(facilities.map((f) => [f.id, f.name]));

      const items: TodayAttentionItemDto[] = [];
      for (const caja of cajas) {
        // La caja global cubre todo el efectivo; la de un local, solo el suyo.
        const days = new Set(
          activity.filter((a) => caja === null || a.facility === caja).map((a) => a.day),
        );
        const open = [...days]
          .filter(
            (d) => !closed.has(`global|${d}`) && (caja === null || !closed.has(`${caja}|${d}`)),
          )
          .sort();
        if (open.length === 0) continue;
        const label = (d: string) =>
          new Date(`${d}T12:00:00Z`).toLocaleDateString('es-ES', {
            day: 'numeric',
            month: 'short',
            timeZone: 'UTC',
          });
        items.push({
          kind: 'cash',
          refId: caja ?? tenantId,
          label: caja ? `Caja de ${names.get(caja) ?? 'un local'}` : 'Caja de toda la empresa',
          detail: `Sin cerrar: ${open.slice(0, 3).map(label).join(', ')}${open.length > 3 ? ` y ${open.length - 3} más` : ''}`,
          date: open[0]!,
          href: `/cash?date=${open[0]!}${caja ? `&facilityId=${caja}` : ''}`,
        });
      }
      return items;
    }, tenantId);
  }

  private async inventoryItems(
    tenantId: string,
    scope: string[] | null,
    facilityId: string | undefined,
  ): Promise<TodayAttentionItemDto[]> {
    const issues = await this.inventory.findIssues(tenantId, scope);
    return issues
      .filter((i) => !facilityId || i.facilityId === facilityId)
      .map((i) => ({
        kind: 'inventory',
        refId: i.unitId,
        label: `Trastero ${i.code}`,
        detail: i.reason,
        date: null,
        href: `/units/${i.unitId}`,
      }));
  }

  private async debts(
    tenantId: string,
    scope: string[] | null,
    facilityId: string | undefined,
    isSnoozed: (customerId: string) => boolean,
  ): Promise<TodayExtrasDto['debts']> {
    const arrears = await this.collections.arrears(tenantId, scope, facilityId);
    const rows = arrears.rows
      .filter((r) => !isSnoozed(r.customerId))
      .sort((a, b) => b.amount - a.amount);
    const top = rows.slice(0, TAKE_DEBTS);
    const contacts = await this.prisma.withTenant(async (tx) => {
      const customerId = { in: top.map((r) => r.customerId) };
      const [sent, notes] = await Promise.all([
        tx.communication.groupBy({
          by: ['customerId'],
          where: { customerId, sentAt: { not: null } },
          _max: { sentAt: true },
        }),
        tx.customerInteraction.groupBy({
          by: ['customerId'],
          where: { customerId },
          _max: { occurredAt: true },
        }),
      ]);
      const last = new Map<string, Date>();
      const note = (id: string | null, at: Date | null) => {
        if (!id || !at) return;
        const known = last.get(id);
        if (!known || at > known) last.set(id, at);
      };
      sent.forEach((s) => note(s.customerId, s._max.sentAt));
      notes.forEach((s) => note(s.customerId, s._max.occurredAt));
      return last;
    }, tenantId);
    return {
      count: rows.length,
      totalAmount: Math.round(rows.reduce((n, r) => n + r.amount, 0) * 100) / 100,
      rows: top.map((r) => ({
        customerId: r.customerId,
        customerName: r.customerName,
        phone: r.phone,
        amount: r.amount,
        days: r.days,
        invoiceCount: r.invoiceCount,
        invoiceIds: r.invoiceIds,
        chargeable: r.chargeable && !r.plan,
        note: r.plan ? 'En plan de pagos' : r.sepaMandate ? 'Va en la remesa' : null,
        nextStep: r.nextStep,
        lastContactAt: contacts.get(r.customerId)?.toISOString() ?? null,
      })),
    };
  }
}
