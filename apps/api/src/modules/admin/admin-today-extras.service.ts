import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  EXPIRED_READ_ONLY_DAYS,
  spainDaysUntil,
  platformLeadName,
  sepaUploadDeadline,
  SUPER_ADMIN_AUDIT_PASSIVE_ACTIONS,
} from '@storageos/shared';

import { todayInTimezone, zonedDayStart } from '../../common/format';
import { loadMrrContext, mrrFor, MRR_SUBSCRIPTION_SELECT } from '../../common/saas-metrics';
import { lastTeamActivityByTenant } from '../../common/team-activity';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { TodayFingerprint } from './today-fingerprint';
import type {
  AdminTodaySepaRemittanceDto,
  AdminAtRiskTenantDto,
  AdminTenantIssueCountDto,
  AdminTodayActivationDto,
  AdminTodayLeadDto,
  PlatformLeadSource,
  AdminTodayDomainDto,
  AdminTodayExpiredTrialDto,
  AdminTodayAssignmentDto,
  AdminTodaySalesUntouchedDto,
  AdminTodayDoneDto,
  AdminTodayInactiveDto,
  AdminTodayPaymentFailureDto,
  AdminTodayRedsysUnansweredDto,
  AdminTodayNpsDto,
  CreateTodaySnoozeInput,
} from '@storageos/shared';

const DAY = 86_400_000;
/** Días de una prueba sin contratos a partir de los que hay que ayudarle. */
const ACTIVATION_DAYS = 7;
/** Hasta qué nota se considera una respuesta NPS baja. */
const NPS_NEGATIVE_MAX = 6;
/** Cobros de la suscripción rechazados que salen en «Hoy» (horas hacia atrás). */
const PAYMENT_FAILURE_HOURS = 48;
/** Días sin que entre nadie del equipo para dar a un cliente por perdido. */
const INACTIVE_DAYS = 14;
/** Un tenant dado de baja o borrado ya no da trabajo a nadie. */
const LIVE_TENANT = { deletedAt: null, status: { not: 'cancelled' as const } };

/** Aviso apartado con la huella de cómo estaba. */
export interface TodaySnoozeRecord {
  id: string;
  kind: string;
  ref: string;
  label: string | null;
  until: string;
  fingerprint: unknown;
  reason: string | null;
  createdByName: string | null;
}

/** Lo que «Hoy» añade a sus fuentes: avisos, activación, reparto y lo cerrado. */
@Injectable()
export class AdminTodayExtrasService {
  constructor(private readonly admin: PrismaAdminService) {}

  // --------------------------------------------------------------- apartados

  async snoozeRecords(now = new Date()): Promise<TodaySnoozeRecord[]> {
    const rows = await this.admin.adminTodaySnooze.findMany({
      where: { until: { gt: now } },
      orderBy: { until: 'asc' },
      include: { createdBy: { select: { fullName: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      ref: r.ref,
      label: r.label,
      until: r.until.toISOString(),
      fingerprint: r.fingerprint,
      reason: r.reason,
      createdByName: r.createdBy?.fullName ?? null,
    }));
  }

  async snooze(
    input: CreateTodaySnoozeInput,
    superAdminId: string,
    fingerprint: TodayFingerprint | null = null,
  ): Promise<void> {
    const data = {
      label: input.label ?? null,
      reason: input.reason || null,
      until: new Date(Date.now() + input.days * DAY),
      createdById: superAdminId,
      fingerprint: fingerprint ?? Prisma.DbNull,
    };
    await this.admin.adminTodaySnooze.upsert({
      where: { kind_ref: { kind: input.kind, ref: input.ref } },
      create: { kind: input.kind, ref: input.ref, ...data },
      update: data,
    });
  }

  /** Quita apartados sin más (lo que ya se ha resuelto o se deshace). */
  async removeSnoozes(ids: string[]): Promise<void> {
    if (ids.length > 0) {
      await this.admin.adminTodaySnooze.deleteMany({ where: { id: { in: ids } } });
    }
  }

  /** Pospone (o recupera) un ticket en Soporte: un solo «posponer» para las dos pantallas. */
  async snoozeTicket(ticketId: string, until: Date | null): Promise<void> {
    // Sin tocar `updated_at`: posponer no es actividad del ticket.
    await this.admin.$executeRaw`
      UPDATE support_tickets SET snoozed_until = ${until}::timestamptz
      WHERE id = ${ticketId}::uuid`;
  }

  /** Tickets pospuestos ahora mismo (desde «Hoy» o desde Soporte). */
  async snoozedTicketIds(now = new Date()): Promise<string[]> {
    const rows = await this.admin.supportTicket.findMany({
      where: { snoozedUntil: { gt: now } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** Pruebas terminadas sin pagar: en solo lectura hasta que se suspenden. */
  async expiredTrials(now = new Date()): Promise<AdminTodayExpiredTrialDto[]> {
    const rows = await this.admin.tenantSubscription.findMany({
      where: {
        status: 'expired',
        tenant: {
          status: 'active',
          deletedAt: null,
          billingExempt: false,
          cancelScheduledAt: null,
          // Una cuenta que nunca se activó no es un cliente que recuperar.
          users: { some: { role: 'owner', emailVerifiedAt: { not: null } } },
        },
      },
      select: {
        tenantId: true,
        currentPeriodEnd: true,
        tenant: {
          select: {
            name: true,
            users: {
              where: { role: 'owner', isActive: true },
              take: 1,
              select: { email: true },
            },
          },
        },
      },
      orderBy: { currentPeriodEnd: 'asc' },
      take: 200,
    });
    return rows.map((r) => {
      const suspendsAt = new Date(r.currentPeriodEnd.getTime() + EXPIRED_READ_ONLY_DAYS * DAY);
      return {
        tenantId: r.tenantId,
        tenantName: r.tenant.name,
        ownerEmail: r.tenant.users[0]?.email ?? null,
        endedAt: r.currentPeriodEnd.toISOString(),
        suspendsAt: suspendsAt.toISOString(),
        daysLeft: Math.max(0, spainDaysUntil(suspendsAt, now)),
      };
    });
  }

  // ------------------------------------------------------------- encargos

  async assignments(): Promise<(AdminTodayAssignmentDto & { id: string })[]> {
    const rows = await this.admin.adminTodayAssignment.findMany({
      where: { superAdmin: { isActive: true } },
      include: { superAdmin: { select: { fullName: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      ref: r.ref,
      superAdminId: r.superAdminId,
      name: r.superAdmin.fullName,
    }));
  }

  async removeAssignments(ids: string[]): Promise<void> {
    if (ids.length > 0) {
      await this.admin.adminTodayAssignment.deleteMany({ where: { id: { in: ids } } });
    }
  }

  /** Prospectos de comerciales sin contactar (en «Hoy», una sola línea). */
  async salesUntouched(): Promise<AdminTodaySalesUntouchedDto> {
    const rows = await this.admin.platformLead.groupBy({
      by: ['salesRepId'],
      where: {
        salesRepId: { not: null },
        status: 'new',
        discardedAt: null,
        firstResponseAt: null,
        salesRep: { isActive: true },
      },
      _count: { _all: true },
    });
    return { count: rows.reduce((n, r) => n + r._count._all, 0), reps: rows.length };
  }

  async unsnooze(id: string): Promise<void> {
    const { count } = await this.admin.adminTodaySnooze.deleteMany({ where: { id } });
    if (count === 0) {
      throw new NotFoundException({ code: 'snooze_not_found', message: 'Aviso no encontrado' });
    }
  }

  // ----------------------------------------------------------------- avisos

  /** Leads nuevos (aún nadie les ha respondido), del más antiguo al más nuevo. */
  async newLeads(now = new Date()): Promise<AdminTodayLeadDto[]> {
    const rows = await this.admin.platformLead.findMany({
      where: {
        status: 'new',
        discardedAt: null,
        // Un prospecto que lleva un comercial y nunca ha escrito no está «sin
        // atender»: se ve en Carteras. Los que llegan solos (o vuelven a
        // escribir) sí, también con comercial.
        OR: [{ salesRepId: null }, { createdById: null }, { awaitingReplySince: { not: null } }],
      },
      // Los más recientes primero: el límite nunca deja fuera al que acaba de entrar.
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        source: true,
        createdAt: true,
        awaitingReplySince: true,
        assignedToId: true,
        assignedTo: { select: { fullName: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      name: platformLeadName(r),
      email: r.email,
      source: r.source as PlatformLeadSource,
      // Desde su último mensaje sin responder (un perdido que vuelve a escribir
      // empieza a contar de nuevo).
      waitingHours: Math.floor(
        (now.getTime() - (r.awaitingReplySince ?? r.createdAt).getTime()) / 3_600_000,
      ),
      assignedToId: r.assignedToId,
      assignedToName: r.assignedTo?.fullName ?? null,
    }));
  }

  async domainsReady(): Promise<AdminTodayDomainDto[]> {
    const rows = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        status: { not: 'cancelled' },
        customDomain: { not: null },
        customDomainVerifiedAt: null,
        // En pausa por plan no es «por activar».
        customDomainPausedVerifiedAt: null,
        customDomainReadyAt: { not: null },
      },
      orderBy: { customDomainReadyAt: 'asc' },
      select: { id: true, name: true, customDomain: true },
    });
    return rows.map((r) => ({ tenantId: r.id, tenantName: r.name, domain: r.customDomain ?? '' }));
  }

  /** Facturas de suscripción sin NIF o domicilio: hay que rectificarlas. */
  async incompleteInvoices(now = new Date()): Promise<AdminTenantIssueCountDto[]> {
    const rows = await this.admin.platformInvoice.groupBy({
      by: ['tenantId'],
      where: {
        status: 'issued',
        issuedAt: { gte: new Date(now.getTime() - 90 * DAY) },
        // Solo las que se pueden corregir (un abono no se rectifica).
        AND: [
          { OR: [{ tenantTaxId: null }, { tenantAddress: null }] },
          { OR: [{ invoiceType: 'F1' }, { correctionMethod: 'substitution' }] },
        ],
        tenant: { deletedAt: null, status: { not: 'cancelled' } },
      },
      _count: { _all: true },
    });
    const names = await this.tenantNames(rows.map((r) => r.tenantId));
    return rows
      .map((r) => ({
        tenantId: r.tenantId,
        tenantName: names.get(r.tenantId) ?? '—',
        count: r._count._all,
      }))
      .sort((a, b) => b.count - a.count);
  }

  private async tenantNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const tenants = await this.admin.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(tenants.map((t) => [t.id, t.name]));
  }

  /** Solicitudes RGPD de inquilinos fuera de plazo: el tenant las tiene sin atender. */
  async rgpdOverdue(now = new Date()): Promise<AdminTenantIssueCountDto[]> {
    const rows = await this.admin.dataSubjectRequest.groupBy({
      by: ['tenantId'],
      where: {
        status: { in: ['open', 'in_progress'] },
        dueAt: { lt: now },
        tenant: { deletedAt: null, status: { not: 'cancelled' } },
      },
      _count: { _all: true },
    });
    if (rows.length === 0) return [];
    const tenants = await this.admin.tenant.findMany({
      where: { id: { in: rows.map((r) => r.tenantId) } },
      select: { id: true, name: true },
    });
    const names = new Map(tenants.map((t) => [t.id, t.name]));
    return rows.map((r) => ({
      tenantId: r.tenantId,
      tenantName: names.get(r.tenantId) ?? '—',
      count: r._count._all,
    }));
  }

  async npsNegative(now = new Date()): Promise<AdminTodayNpsDto[]> {
    const rows = await this.admin.platformNpsResponse.findMany({
      where: {
        score: { lte: NPS_NEGATIVE_MAX },
        respondedAt: { gte: new Date(now.getTime() - 30 * DAY) },
        tenant: { deletedAt: null, status: { not: 'cancelled' } },
      },
      orderBy: { respondedAt: 'desc' },
      // Más de las que se enseñan: las apartadas se quitan después y no deben
      // dejar fuera a las siguientes.
      take: 100,
      select: {
        id: true,
        surveyId: true,
        respondedAt: true,
        tenantId: true,
        score: true,
        comment: true,
        tenant: { select: { name: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      surveyId: r.surveyId,
      respondedAt: (r.respondedAt ?? now).toISOString(),
      tenantId: r.tenantId,
      tenantName: r.tenant.name,
      score: r.score ?? 0,
      comment: r.comment,
    }));
  }

  // -------------------------------------------------------------- activación

  /** Pruebas de más de una semana sin ningún contrato firmado. */
  async activationStalled(now = new Date()): Promise<AdminTodayActivationDto[]> {
    const rows = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'trial',
        createdAt: { lte: new Date(now.getTime() - ACTIVATION_DAYS * DAY) },
        contracts: { none: { signedAt: { not: null } } },
        // Sin activar la cuenta no pueden hacer nada: ya reciben «activa tu cuenta».
        users: { some: { role: 'owner', emailVerifiedAt: { not: null } } },
      },
      // Los más recientes primero: son los que aún se pueden recuperar.
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        name: true,
        createdAt: true,
        users: {
          where: { role: 'owner', isActive: true },
          take: 1,
          select: { email: true },
        },
        _count: { select: { facilities: { where: { deletedAt: null } }, units: true } },
      },
    });
    return rows.map((r) => ({
      tenantId: r.id,
      tenantName: r.name,
      ownerEmail: r.users[0]?.email ?? null,
      daysSinceSignup: Math.floor((now.getTime() - r.createdAt.getTime()) / DAY),
      missing: r._count.facilities === 0 ? 'facility' : r._count.units === 0 ? 'units' : 'contract',
    }));
  }

  /** Añade a cada prueba cuánto la está usando. */
  async withTrialUsage(trials: AdminAtRiskTenantDto[]): Promise<AdminAtRiskTenantDto[]> {
    if (trials.length === 0) return trials;
    const ids = trials.map((t) => t.id);
    const [counts, logins] = await Promise.all([
      this.admin.tenant.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          _count: {
            select: {
              facilities: { where: { deletedAt: null } },
              units: true,
              contracts: { where: { signedAt: { not: null } } },
            },
          },
        },
      }),
      lastTeamActivityByTenant(this.admin, ids),
    ]);
    const countBy = new Map(counts.map((c) => [c.id, c._count]));
    const loginBy = logins;
    return trials.map((t) => ({
      ...t,
      usage: {
        facilities: countBy.get(t.id)?.facilities ?? 0,
        units: countBy.get(t.id)?.units ?? 0,
        contracts: countBy.get(t.id)?.contracts ?? 0,
        lastLoginAt: loginBy.get(t.id)?.toISOString() ?? null,
      },
    }));
  }

  // ------------------------------------------------------------- el dinero

  /**
   * Lo que paga al mes cada tenant: el plan y los extras sin suspender (precio
   * de lista, como el MRR de la lista de tenants).
   */
  async monthlyByTenant(tenantIds: string[]): Promise<Map<string, number>> {
    const ids = [...new Set(tenantIds)];
    if (ids.length === 0) return new Map();
    // Cuota al mes sin IVA (la anual entre 12, con su descuento, + extras): la
    // misma cuenta que el MRR (`tenantMrr`). En una prueba, lo que pagaría.
    const [subs, ctx] = await Promise.all([
      this.admin.tenantSubscription.findMany({
        where: { tenantId: { in: ids } },
        select: MRR_SUBSCRIPTION_SELECT,
      }),
      loadMrrContext(this.admin, ids),
    ]);
    const out = new Map<string, number>();
    for (const s of subs) out.set(s.tenantId, mrrFor(ctx, s.tenantId, s).total);
    return out;
  }

  /**
   * Cobros automáticos con la tarjeta guardada que llevan 48 h sin respuesta
   * del banco: el super admin los resuelve («Se cobró» / «No se cobró»). El
   * más antiguo primero.
   */
  async redsysUnanswered(now = new Date()): Promise<AdminTodayRedsysUnansweredDto[]> {
    const rows = await this.admin.platformRedsysOrder.findMany({
      where: {
        status: 'charging',
        createdAt: { lte: new Date(now.getTime() - 48 * 3_600_000) },
        tenant: LIVE_TENANT,
      },
      include: { tenant: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    return rows.map((r) => ({
      order: r.order,
      tenantId: r.tenantId,
      tenantName: r.tenant.name,
      amount: r.amountCents / 100,
      createdAt: r.createdAt.toISOString(),
      hours: Math.floor((now.getTime() - r.createdAt.getTime()) / 3_600_000),
    }));
  }

  /**
   * Remesas SEPA de la plataforma preparadas y sin confirmar que piden algo
   * hoy: subir el fichero al banco (último día o pasado, sin descargar) o
   * confirmarla (el cargo ya llegó). Las descargadas que esperan al cargo salen
   * como «esperando», sin contar como urgentes.
   */
  async sepaRemittances(now = new Date()): Promise<AdminTodaySepaRemittanceDto[]> {
    const today = todayInTimezone('Europe/Madrid', now).toISOString().slice(0, 10);
    const rows = await this.admin.platformSepaRemittance.findMany({
      where: { status: 'generated' },
      omit: { xml: true },
      orderBy: { collectionDate: 'asc' },
      take: 20,
    });
    return rows.map((r) => {
      const collectionDate = r.collectionDate.toISOString().slice(0, 10);
      const uploadDeadline = sepaUploadDeadline(collectionDate);
      const downloaded = !!r.fileDownloadedAt;
      const state: AdminTodaySepaRemittanceDto['state'] =
        today >= collectionDate
          ? 'confirm'
          : !downloaded && today >= uploadDeadline
            ? 'upload'
            : 'waiting';
      return {
        id: r.id,
        name: r.name,
        collectionDate,
        uploadDeadline,
        itemCount: r.itemCount,
        total: r.totalAmount / 100,
        downloaded,
        automatic: r.createdBySuperAdminId === null,
        state,
      };
    });
  }

  /**
   * Cobros de la suscripción rechazados en las últimas 48 h: cargos de Stripe,
   * tarjeta de Redsys de la plataforma y adeudos SEPA devueltos. Uno por tenant
   * (el último) y sin los que ya han pagado después. De más dinero a menos.
   */
  async paymentFailures(now = new Date()): Promise<AdminTodayPaymentFailureDto[]> {
    const since = new Date(now.getTime() - PAYMENT_FAILURE_HOURS * 3_600_000);
    const [payments, orders, bounces] = await Promise.all([
      this.admin.tenantSubscriptionPayment.findMany({
        where: { status: 'failed', recoveredAt: null, updatedAt: { gte: since } },
        select: {
          tenantId: true,
          provider: true,
          amount: true,
          currency: true,
          failedAttempts: true,
          updatedAt: true,
        },
      }),
      this.admin.platformRedsysOrder.findMany({
        where: { status: 'failed', createdAt: { gte: since } },
        select: {
          tenantId: true,
          amountCents: true,
          dsResponse: true,
          kind: true,
          createdAt: true,
        },
      }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { itemStatus: 'bounced', bouncedAt: { gte: since } },
        select: { tenantId: true, amount: true, bounceReason: true, bouncedAt: true },
      }),
    ]);
    type Failure = Omit<
      AdminTodayPaymentFailureDto,
      'tenantName' | 'failures' | 'pastDue' | 'currency'
    > & {
      currency: string;
      at: Date;
    };
    const all: Failure[] = [
      ...payments.map((p) => ({
        tenantId: p.tenantId,
        source: (p.provider === 'stripe' ? 'stripe' : 'other') as Failure['source'],
        amount: Number(p.amount),
        currency: p.currency,
        reason:
          p.failedAttempts > 1
            ? `Cargo rechazado (${p.failedAttempts} intentos)`
            : 'Cargo rechazado',
        failedAt: p.updatedAt.toISOString(),
        at: p.updatedAt,
      })),
      ...orders.map((o) => ({
        tenantId: o.tenantId,
        source: 'redsys' as const,
        amount: o.amountCents / 100,
        currency: 'EUR',
        reason: `${o.kind === 'auto' ? 'Tarjeta guardada rechazada' : 'Pago con tarjeta rechazado'}${
          !o.dsResponse
            ? ''
            : /^\d+$/.test(o.dsResponse)
              ? ` (código ${o.dsResponse})`
              : ` (${o.dsResponse})`
        }`,
        failedAt: o.createdAt.toISOString(),
        at: o.createdAt,
      })),
      ...bounces.map((b) => {
        const at = b.bouncedAt ?? now;
        return {
          tenantId: b.tenantId,
          source: 'sepa' as const,
          amount: b.amount / 100,
          currency: 'EUR',
          reason: b.bounceReason ? `Adeudo devuelto: ${b.bounceReason}` : 'Adeudo devuelto',
          failedAt: at.toISOString(),
          at,
        };
      }),
    ];
    if (all.length === 0) return [];
    const ids = [...new Set(all.map((f) => f.tenantId))];
    const [tenants, paid] = await Promise.all([
      this.admin.tenant.findMany({
        where: { id: { in: ids }, ...LIVE_TENANT, billingExempt: false },
        select: { id: true, name: true, subscription: { select: { status: true } } },
      }),
      this.admin.tenantSubscriptionPayment.groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: ids }, status: 'paid', paidAt: { gte: since } },
        _max: { paidAt: true },
      }),
    ]);
    const tenantBy = new Map(tenants.map((t) => [t.id, t]));
    const paidBy = new Map(paid.map((p) => [p.tenantId, p._max.paidAt]));
    const byTenant = new Map<string, { last: Failure; count: number }>();
    for (const f of all) {
      if (!tenantBy.has(f.tenantId)) continue;
      // Ya ha pagado después del rechazo: no hay nada que hacer.
      const paidAt = paidBy.get(f.tenantId);
      if (paidAt && paidAt > f.at) continue;
      const cur = byTenant.get(f.tenantId);
      if (!cur) byTenant.set(f.tenantId, { last: f, count: 1 });
      else {
        cur.count += 1;
        if (f.at > cur.last.at) cur.last = f;
      }
    }
    return [...byTenant.values()]
      .map(({ last, count }) => {
        const t = tenantBy.get(last.tenantId)!;
        return {
          tenantId: last.tenantId,
          tenantName: t.name,
          source: last.source,
          amount: Math.round(last.amount * 100) / 100,
          currency: last.currency,
          reason: last.reason,
          failedAt: last.failedAt,
          failures: count,
          pastDue: t.subscription?.status === 'past_due',
        };
      })
      .sort((a, b) => b.amount - a.amount || b.failedAt.localeCompare(a.failedAt));
  }

  /**
   * Clientes de pago (suscripción activa de un plan con precio, sin exentos ni
   * pruebas) en los que nadie del equipo entra desde hace 14 días: riesgo de
   * baja. Los que más pagan, primero.
   */
  async inactivePaying(now = new Date()): Promise<AdminTodayInactiveDto[]> {
    const cutoff = new Date(now.getTime() - INACTIVE_DAYS * DAY);
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'active',
        // Una cuenta de menos de 14 días aún no ha tenido tiempo de «dejar de entrar».
        createdAt: { lt: cutoff },
        cancelScheduledAt: null,
        subscription: {
          status: 'active',
          plan: { priceMonthly: { gt: 0 } },
          // Quien ya ha pedido la baja no es un «riesgo de baja».
          cancelRequestedAt: null,
          cancelAtPeriodEnd: false,
        },
      },
      select: {
        id: true,
        name: true,
        subscription: { select: { plan: { select: { name: true } } } },
      },
    });
    if (tenants.length === 0) return [];
    // Último uso real (inicio de sesión o sesión renovada con la app abierta).
    const loginBy = await lastTeamActivityByTenant(
      this.admin,
      tenants.map((t) => t.id),
    );
    const idle = tenants.filter((t) => {
      const last = loginBy.get(t.id) ?? null;
      return !last || last < cutoff;
    });
    if (idle.length === 0) return [];
    const monthly = await this.monthlyByTenant(idle.map((t) => t.id));
    return idle
      .map((t) => {
        const last = loginBy.get(t.id) ?? null;
        return {
          tenantId: t.id,
          tenantName: t.name,
          planName: t.subscription?.plan?.name ?? null,
          monthly: monthly.get(t.id) ?? 0,
          lastLoginAt: last?.toISOString() ?? null,
          daysSinceLogin: last ? Math.floor((now.getTime() - last.getTime()) / DAY) : null,
        };
      })
      .sort((a, b) => b.monthly - a.monthly || a.tenantName.localeCompare(b.tenantName));
  }

  // ----------------------------------------------------- reparto y lo cerrado

  /** Nombres de quienes llevan algo de la bandeja. */
  async adminNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const admins = await this.admin.superAdmin.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true },
    });
    return new Map(admins.map((a) => [a.id, a.fullName]));
  }

  /** Lo cerrado hoy (día de España). */
  async done(now = new Date()): Promise<AdminTodayDoneDto> {
    const start = zonedDayStart(todayInTimezone('Europe/Madrid', now).toISOString().slice(0, 10));
    const [answered, tenantFollowups, leadFollowups, actions] = await Promise.all([
      // Tickets distintos respondidos hoy (no mensajes: tres respuestas al mismo
      // ticket son un ticket).
      this.admin.supportTicketMessage.findMany({
        where: { authorAdminId: { not: null }, isInternal: false, createdAt: { gte: start } },
        distinct: ['ticketId'],
        select: { ticketId: true },
      }),
      this.admin.tenantFollowup.count({
        where: { status: 'done', completedAt: { gte: start } },
      }),
      this.admin.platformLeadFollowup.count({
        where: { status: 'done', completedAt: { gte: start } },
      }),
      this.admin.superAdminAuditLog.findMany({
        where: {
          occurredAt: { gte: start },
          superAdminId: { not: null },
          // Lo de los comerciales se ve en su apartado.
          superAdmin: { role: { not: 'sales' } },
          action: { notIn: [...SUPER_ADMIN_AUDIT_PASSIVE_ACTIONS] },
          NOT: [{ action: { startsWith: 'admin.login' } }, { action: { startsWith: 'admin.2fa' } }],
        },
        orderBy: { occurredAt: 'desc' },
        take: 30,
        select: {
          id: true,
          action: true,
          occurredAt: true,
          superAdmin: { select: { fullName: true } },
        },
      }),
    ]);
    return {
      ticketsAnswered: answered.length,
      followupsDone: tenantFollowups + leadFollowups,
      actions: actions.map((a) => ({
        id: a.id,
        at: a.occurredAt.toISOString(),
        action: a.action,
        adminName: a.superAdmin?.fullName ?? null,
      })),
    };
  }
}
