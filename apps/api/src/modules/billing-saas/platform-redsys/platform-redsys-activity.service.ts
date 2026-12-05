import { BadRequestException, Injectable } from '@nestjs/common';
import { madridDayKey, redsysCardExpiry } from '@storageos/shared';

import { insensitiveContains } from '../../../common/insensitive-match';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { chargeForPeriods, REDSYS_UNANSWERED_AFTER_MS } from '../platform-due';
import { PlatformPaymentPromisesService } from '../platform-payment-promises.service';
import { computeDues, DUE_SUBSCRIPTION_INCLUDE } from '../subscription-due.loader';

import { redsysOrderOutcome, redsysOrderViewStatus } from './platform-redsys-outcome';
import {
  AUTO_CHARGE_MAX_ATTEMPTS,
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from './platform-redsys-schedule';
import { PlatformRedsysService } from './platform-redsys.service';

import type { Prisma } from '@storageos/database';
import type {
  PlatformRedsysActivityDto,
  PlatformRedsysAutoChargeTenantDto,
  PlatformRedsysOrderDto,
  PlatformRedsysOrdersPageDto,
  PlatformRedsysOrdersQuery,
} from '@storageos/shared';

const DAY_MS = 86_400_000;
const SUMMARY_DAYS = 30;
const UPCOMING_DAYS = 7;
/** Tope de tenants en cobro automático que se pintan (los demás, en el contador). */
const MAX_TENANTS = 300;

type OrderRow = Prisma.PlatformRedsysOrderGetPayload<{
  include: { tenant: { select: { name: true } } };
}>;

/** Orden de importancia en la lista de tenants (lo que hay que mirar, arriba). */
const STATE_RANK: Record<PlatformRedsysAutoChargeTenantDto['state'], number> = {
  unanswered: 0,
  unregistered: 1,
  exhausted: 2,
  retrying: 3,
  charging: 4,
  due: 5,
  paused: 6,
  promise: 7,
  cancel_scheduled: 8,
  scheduled: 9,
};

/**
 * Actividad del TPV de la plataforma para la pantalla del super admin: quién
 * se cobra solo con su tarjeta (caducidad, próximo cobro y último resultado),
 * los últimos pedidos con filtros, lo que está sin respuesta o sin registrar,
 * los rechazos por motivo y el último aviso recibido del banco. Solo lee.
 */
@Injectable()
export class PlatformRedsysActivityService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly redsys: PlatformRedsysService,
    private readonly promises: PlatformPaymentPromisesService,
  ) {}

  async activity(now = new Date()): Promise<PlatformRedsysActivityDto> {
    const since = new Date(now.getTime() - SUMMARY_DAYS * DAY_MS);
    const unansweredBefore = new Date(now.getTime() - REDSYS_UNANSWERED_AFTER_MS);
    const [cfg, settings, tenants, paidAgg, failedRows, counts, attentionRows] = await Promise.all([
      this.redsys.resolved(),
      this.admin.platformRedsysSettings.findFirst({
        select: {
          lastNotificationAt: true,
          lastNotificationOrder: true,
          lastNotificationResult: true,
        },
      }),
      this.autoChargeTenants(now),
      this.admin.platformRedsysOrder.aggregate({
        where: { status: 'paid', paidAt: { gte: since }, amountCents: { gt: 0 } },
        _count: { _all: true },
        _sum: { amountCents: true },
      }),
      this.admin.platformRedsysOrder.findMany({
        where: { status: 'failed', createdAt: { gte: since } },
        select: {
          status: true,
          kind: true,
          dsResponse: true,
          createdAt: true,
          paymentId: true,
          registerError: true,
          amountCents: true,
        },
      }),
      Promise.all([
        this.admin.platformRedsysOrder.count({
          where: { status: 'charging', createdAt: { gt: unansweredBefore } },
        }),
        this.admin.platformRedsysOrder.count({
          where: { status: 'charging', createdAt: { lte: unansweredBefore } },
        }),
        this.admin.platformRedsysOrder.count({ where: { status: 'paid', paymentId: null } }),
      ]),
      this.admin.platformRedsysOrder.findMany({
        where: { OR: [{ status: 'charging' }, { status: 'paid', paymentId: null }] },
        include: { tenant: { select: { name: true } } },
        orderBy: [{ createdAt: 'asc' }, { order: 'asc' }],
        take: 50,
      }),
    ]);
    const [chargingCount, unansweredCount, unregisteredCount] = counts;

    const rejections = new Map<string, { count: number; lastAt: Date }>();
    for (const r of failedRows) {
      const outcome = redsysOrderOutcome(r, now) ?? 'Rechazado';
      const cur = rejections.get(outcome);
      if (cur) {
        cur.count += 1;
        if (r.createdAt > cur.lastAt) cur.lastAt = r.createdAt;
      } else {
        rejections.set(outcome, { count: 1, lastAt: r.createdAt });
      }
    }

    const upcomingUntil = now.getTime() + UPCOMING_DAYS * DAY_MS;
    const upcoming = tenants.list.filter(
      (t) =>
        t.nextChargeAt &&
        t.amount !== null &&
        new Date(t.nextChargeAt).getTime() <= upcomingUntil &&
        (t.state === 'scheduled' || t.state === 'due' || t.state === 'retrying'),
    );

    let lastNotification: PlatformRedsysActivityDto['lastNotification'] = null;
    if (settings?.lastNotificationAt) {
      const order = settings.lastNotificationOrder;
      const row = order
        ? await this.admin.platformRedsysOrder.findUnique({
            where: { order },
            select: { tenantId: true, tenant: { select: { name: true } } },
          })
        : null;
      lastNotification = {
        at: settings.lastNotificationAt.toISOString(),
        order,
        result: (settings.lastNotificationResult ?? 'unknown_order') as NonNullable<
          PlatformRedsysActivityDto['lastNotification']
        >['result'],
        tenantId: row?.tenantId ?? null,
        tenantName: row?.tenant.name ?? null,
      };
    }

    return {
      generatedAt: now.toISOString(),
      autoChargeRunning: !!cfg?.enabled && cfg.cardOnFileEnabled,
      nextRunAt: nextAutoChargeRun(now).toISOString(),
      summary: {
        days: SUMMARY_DAYS,
        paidCount: paidAgg._count._all,
        paidAmount: (paidAgg._sum.amountCents ?? 0) / 100,
        failedCount: failedRows.length,
        chargingCount,
        unansweredCount,
        unregisteredCount,
        autoChargeTenants: tenants.total,
        upcomingCount: upcoming.length,
        upcomingAmount: Math.round(upcoming.reduce((s, t) => s + (t.amount ?? 0), 0) * 100) / 100,
      },
      lastNotification,
      rejections: [...rejections.entries()]
        .map(([outcome, v]) => ({ outcome, count: v.count, lastAt: v.lastAt.toISOString() }))
        .sort((a, b) => b.count - a.count || b.lastAt.localeCompare(a.lastAt)),
      attention: attentionRows.map((r) => toOrderDto(r, now)),
      autoChargeTenants: tenants.list,
    };
  }

  /** Los tenants que se cobran solos, con su tarjeta, su próximo cobro y el último resultado. */
  private async autoChargeTenants(
    now: Date,
  ): Promise<{ total: number; list: PlatformRedsysAutoChargeTenantDto[] }> {
    const where: Prisma.TenantSubscriptionWhereInput = {
      billingMode: 'redsys',
      tenant: {
        deletedAt: null,
        status: { not: 'cancelled' },
        platformRedsysCard: { isNot: null },
      },
    };
    const [total, subs, cfg] = await Promise.all([
      this.admin.tenantSubscription.count({ where }),
      this.admin.tenantSubscription.findMany({
        where,
        include: DUE_SUBSCRIPTION_INCLUDE,
        orderBy: { tenantId: 'asc' },
        take: MAX_TENANTS,
      }),
      this.redsys.resolved(),
    ]);
    if (subs.length === 0) return { total, list: [] };
    const running = !!cfg?.enabled && cfg.cardOnFileEnabled;
    // El cobro automático cobra siempre la cuota mensual.
    const rows = subs.map((s) => ({ ...s, billingCycle: 'monthly' }));
    const ids = rows.map((r) => r.tenantId);
    const [{ ctx, dues }, cards, lastOrders, paused] = await Promise.all([
      computeDues(this.admin, rows, now),
      this.admin.platformRedsysCard.findMany({ where: { tenantId: { in: ids } } }),
      this.admin.platformRedsysOrder.findMany({
        where: { tenantId: { in: ids }, kind: 'auto' },
        orderBy: [{ tenantId: 'asc' }, { createdAt: 'desc' }],
        distinct: ['tenantId'],
        include: { tenant: { select: { name: true } } },
      }),
      this.promises.pausedTenantIds(ids, now),
    ]);
    const today = madridDayKey(now);
    const cardBy = new Map(cards.map((c) => [c.tenantId, c]));
    const lastBy = new Map(lastOrders.map((o) => [o.tenantId, o]));

    const list = rows.map((sub): PlatformRedsysAutoChargeTenantDto => {
      const card = cardBy.get(sub.tenantId);
      const exp = redsysCardExpiry(card?.expMonth, card?.expYear, today);
      const due = dues.get(sub.tenantId) ?? null;
      const attempts = ctx.redsys.get(sub.tenantId)?.attempts ?? [];
      const failed = attempts.filter((a) => a.status === 'failed').length;
      const charge = due?.charging ? chargeForPeriods(due, 1) : null;
      const amount = charge && charge.gross > 0 ? charge.total : null;
      const collecting = due?.overdue?.collecting ?? null;

      let state: PlatformRedsysAutoChargeTenantDto['state'];
      let nextChargeAt: Date | null = null;
      // Primero lo que ya está en el banco; luego por qué no se cobra.
      if (attempts.some((a) => a.status === 'paid_unregistered')) {
        state = 'unregistered';
      } else if (collecting === 'redsys_unanswered') {
        state = 'unanswered';
      } else if (collecting === 'redsys_charging') {
        state = 'charging';
      } else if (!running) {
        state = 'paused';
      } else if (sub.tenant.cancelScheduledAt) {
        state = 'cancel_scheduled';
      } else if (paused.has(sub.tenantId)) {
        state = 'promise';
      } else if (failed >= AUTO_CHARGE_MAX_ATTEMPTS) {
        state = 'exhausted';
      } else if (failed > 0 && attempts[0]) {
        state = 'retrying';
        const from = autoChargeRetryFrom(attempts[0].createdAt);
        nextChargeAt = nextAutoChargeRun(from > now ? from : now);
      } else if (sub.currentPeriodEnd.getTime() <= now.getTime()) {
        state = 'due';
        nextChargeAt = amount !== null ? nextAutoChargeRun(now) : null;
      } else {
        state = 'scheduled';
        nextChargeAt = amount !== null ? nextAutoChargeRun(sub.currentPeriodEnd) : null;
      }

      const last = lastBy.get(sub.tenantId);
      return {
        tenantId: sub.tenantId,
        tenantName: sub.tenant.name,
        card: {
          last4: card?.last4 ?? null,
          brand: card?.brand ?? null,
          expMonth: card?.expMonth ?? null,
          expYear: card?.expYear ?? null,
          expiresOn: exp?.expiresOn ?? null,
          expiry: exp?.state ?? null,
        },
        amount,
        nextChargeAt: nextChargeAt?.toISOString() ?? null,
        state,
        failedAttempts: failed,
        lastResult: last
          ? {
              order: last.order,
              status: redsysOrderViewStatus(last, now),
              at: (last.paidAt ?? last.createdAt).toISOString(),
              amount: last.amountCents / 100,
              outcome: redsysOrderOutcome(last, now),
            }
          : null,
      };
    });
    list.sort(
      (a, b) =>
        STATE_RANK[a.state] - STATE_RANK[b.state] ||
        (a.nextChargeAt ?? '9999').localeCompare(b.nextChargeAt ?? '9999') ||
        a.tenantName.localeCompare(b.tenantName, 'es'),
    );
    return { total, list };
  }

  /** Últimos pedidos del TPV con filtros, por páginas (cursor `fecha|pedido`). */
  async orders(
    q: PlatformRedsysOrdersQuery,
    now = new Date(),
  ): Promise<PlatformRedsysOrdersPageDto> {
    const unansweredBefore = new Date(now.getTime() - REDSYS_UNANSWERED_AFTER_MS);
    const and: Prisma.PlatformRedsysOrderWhereInput[] = [];
    switch (q.status) {
      case 'charging':
        and.push({ status: 'charging', createdAt: { gt: unansweredBefore } });
        break;
      case 'unanswered':
        and.push({ status: 'charging', createdAt: { lte: unansweredBefore } });
        break;
      case 'paid':
        and.push({ status: 'paid', paymentId: { not: null } });
        break;
      case 'unregistered':
        and.push({ status: 'paid', paymentId: null });
        break;
      case 'pending':
      case 'failed':
      case 'replaced':
        and.push({ status: q.status });
        break;
      default:
        break;
    }
    if (q.kind) and.push({ kind: q.kind });
    if (q.payMethod) and.push({ payMethod: q.payMethod });
    if (q.tenantId) and.push({ tenantId: q.tenantId });
    if (q.search) {
      and.push({
        OR: [
          { order: insensitiveContains(q.search) },
          { tenant: { name: insensitiveContains(q.search) } },
        ],
      });
    }
    if (q.cursor) {
      const [at, order] = q.cursor.split('|');
      const date = at ? new Date(at) : null;
      if (!date || Number.isNaN(date.getTime()) || !order) {
        throw new BadRequestException({ code: 'invalid_cursor', message: 'Cursor no válido' });
      }
      and.push({
        OR: [{ createdAt: { lt: date } }, { createdAt: date, order: { lt: order } }],
      });
    }
    const rows = await this.admin.platformRedsysOrder.findMany({
      where: and.length ? { AND: and } : {},
      include: { tenant: { select: { name: true } } },
      orderBy: [{ createdAt: 'desc' }, { order: 'desc' }],
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => toOrderDto(r, now)),
      nextCursor:
        rows.length > q.limit && last ? `${last.createdAt.toISOString()}|${last.order}` : null,
    };
  }
}

function toOrderDto(r: OrderRow, now: Date): PlatformRedsysOrderDto {
  return {
    order: r.order,
    tenantId: r.tenantId,
    tenantName: r.tenant.name,
    kind: r.kind === 'auto' ? 'auto' : 'redirect',
    payMethod: r.payMethod === 'card' || r.payMethod === 'bizum' ? r.payMethod : null,
    amount: r.amountCents / 100,
    months: r.months,
    status: redsysOrderViewStatus(r, now),
    dsResponse: r.dsResponse,
    outcome: redsysOrderOutcome(r, now),
    saveCard: r.saveCard,
    createdAt: r.createdAt.toISOString(),
    paidAt: r.paidAt?.toISOString() ?? null,
    notifiedAt: r.notifiedAt?.toISOString() ?? null,
    paymentId: r.paymentId,
    registerError: r.registerError,
  };
}
