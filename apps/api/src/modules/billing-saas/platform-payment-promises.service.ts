import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PAYMENT_PROMISE_MAX_DAYS } from '@storageos/shared';

import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';
import { isUniqueViolation } from '../../common/prisma-errors';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { madridDayDate, madridDayIndex, promisePausesOn } from './platform-dunning-schedule';
import { DUE_SUBSCRIPTION_INCLUDE, computeDues } from './subscription-due.loader';

import type {
  AdminPaymentPromiseDto,
  AdminPaymentPromisesDto,
  CreatePaymentPromiseInput,
  PaymentPromiseEndReason,
} from '@storageos/shared';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Día de una columna DATE (medianoche UTC) como índice de día. */
const dateColumnDay = (d: Date) => Math.round(d.getTime() / DAY_MS);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

interface PromiseRow {
  id: string;
  tenantId: string;
  until: Date;
  reason: string;
  createdAt: Date;
  createdByName: string | null;
  endedAt: Date | null;
  endedReason: string | null;
}

export { promisePausesOn };

/**
 * Promesas de pago de los tenants: «no reclamar hasta el día X». Mientras
 * esté vigente, el escalado de impagos no recuerda ni suspende, no salen los
 * avisos de suspensión ni el «Enviar recordatorio» a mano. Se cierra sola al
 * pagar y, si pasa el día sin pagar, se cierra con aviso al super admin y el
 * escalado sigue (un paso por día).
 */
@Injectable()
export class PlatformPaymentPromisesService {
  private readonly logger = new Logger(PlatformPaymentPromisesService.name);

  constructor(private readonly admin: PrismaAdminService) {}

  toDto(row: PromiseRow, now = new Date()): AdminPaymentPromiseDto {
    return {
      id: row.id,
      tenantId: row.tenantId,
      until: isoDay(row.until),
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
      createdByName: row.createdByName,
      expired: !row.endedAt && !promisePausesOn(row.until, now),
      endedAt: row.endedAt?.toISOString() ?? null,
      endedReason: (row.endedReason as PaymentPromiseEndReason | null) ?? null,
    };
  }

  /** Promesas vigentes (sin cerrar) de varios tenants. */
  async activeFor(tenantIds: string[]): Promise<Map<string, PromiseRow>> {
    const out = new Map<string, PromiseRow>();
    if (tenantIds.length === 0) return out;
    const rows = await this.admin.platformPaymentPromise.findMany({
      where: { tenantId: { in: tenantIds }, endedAt: null },
    });
    for (const r of rows) out.set(r.tenantId, r);
    return out;
  }

  /** Tenants con una promesa que hoy pausa el escalado. */
  async pausedTenantIds(tenantIds: string[], now = new Date()): Promise<Set<string>> {
    const active = await this.activeFor(tenantIds);
    return new Set(
      [...active.values()].filter((p) => promisePausesOn(p.until, now)).map((p) => p.tenantId),
    );
  }

  /** Todos los tenants con una promesa que hoy pausa el escalado. */
  async pausedNow(now = new Date()): Promise<Set<string>> {
    const rows = await this.admin.platformPaymentPromise.findMany({
      where: { endedAt: null },
      select: { tenantId: true, until: true },
    });
    return new Set(rows.filter((p) => promisePausesOn(p.until, now)).map((p) => p.tenantId));
  }

  async list(tenantId: string, now = new Date()): Promise<AdminPaymentPromisesDto> {
    await this.assertTenant(tenantId);
    const rows = await this.admin.platformPaymentPromise.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const active = rows.find((r) => !r.endedAt) ?? null;
    return {
      active: active ? this.toDto(active, now) : null,
      history: rows.filter((r) => r.endedAt).map((r) => this.toDto(r, now)),
    };
  }

  private async assertTenant(tenantId: string) {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, deletedAt: true, status: true, name: true },
    });
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    return tenant;
  }

  /**
   * Crea la promesa (sustituye la vigente si la hay). El día va de hoy a
   * `PAYMENT_PROMISE_MAX_DAYS` días más tarde, en hora de Madrid.
   */
  async create(
    tenantId: string,
    input: CreatePaymentPromiseInput,
    superAdminId: string | null,
    now = new Date(),
  ): Promise<AdminPaymentPromiseDto> {
    const tenant = await this.assertTenant(tenantId);
    if (tenant.deletedAt || tenant.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_not_live',
        message: 'Está dado de baja o anonimizado: no se le reclama nada.',
      });
    }
    const until = new Date(`${input.until}T00:00:00Z`);
    if (Number.isNaN(until.getTime()) || isoDay(until) !== input.until) {
      throw new BadRequestException({ code: 'invalid_date', message: 'La fecha no existe.' });
    }
    const today = madridDayIndex(now);
    const day = dateColumnDay(until);
    if (day < today) {
      throw new BadRequestException({
        code: 'date_in_past',
        message: 'El día de la promesa no puede ser anterior a hoy.',
      });
    }
    if (day > today + PAYMENT_PROMISE_MAX_DAYS) {
      throw new BadRequestException({
        code: 'date_too_far',
        message: `La promesa no puede ir más allá de ${PAYMENT_PROMISE_MAX_DAYS} días.`,
      });
    }
    // Solo con algo que reclamar (la cuota o un extra vencidos): si no, la
    // tarea diaria la cerraría como pagada al momento.
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    const due = sub ? (await computeDues(this.admin, [sub], now)).dues.get(tenantId) : undefined;
    if (!due?.overdue && !due?.addons.some((a) => a.overdue)) {
      throw new BadRequestException({
        code: 'nothing_overdue',
        message: 'No tiene cuotas ni extras vencidos: no hace falta una promesa de pago.',
      });
    }
    const author = superAdminId
      ? await this.admin.superAdmin.findUnique({
          where: { id: superAdminId },
          select: { fullName: true },
        })
      : null;
    const create = () =>
      this.admin.$transaction(async (tx) => {
        await tx.platformPaymentPromise.updateMany({
          where: { tenantId, endedAt: null },
          data: { endedAt: now, endedReason: 'replaced', endedById: superAdminId },
        });
        return tx.platformPaymentPromise.create({
          data: {
            tenantId,
            until,
            reason: input.reason,
            createdById: superAdminId,
            createdByName: author?.fullName ?? null,
            createdAt: now,
          },
        });
      });
    let row: PromiseRow;
    try {
      row = await create();
    } catch (err) {
      // Dos a la vez: la segunda vuelve a intentarlo (sustituye a la primera).
      if (!isUniqueViolation(err)) throw err;
      row = await create();
    }
    return this.toDto(row, now);
  }

  /** Quita la promesa vigente (el escalado vuelve a contar desde hoy, un paso por día). */
  async remove(tenantId: string, superAdminId: string | null, now = new Date()): Promise<void> {
    await this.assertTenant(tenantId);
    const { count } = await this.admin.platformPaymentPromise.updateMany({
      where: { tenantId, endedAt: null },
      data: { endedAt: now, endedReason: 'removed', endedById: superAdminId },
    });
    if (count === 0) {
      throw new NotFoundException({
        code: 'promise_not_found',
        message: 'No tiene ninguna promesa de pago vigente.',
      });
    }
  }

  /**
   * Cierra las promesas que ya no hacen falta (lo hace la tarea diaria antes
   * del escalado):
   *  - pagó (ya no debe la cuota) o se dio de baja → cerrada;
   *  - pasó el día sin pagar → cerrada como «venció sin pagar», con aviso al
   *    super admin; el escalado sigue desde donde iba.
   */
  async settle(now = new Date()): Promise<{ paid: number; expired: number }> {
    const rows = await this.admin.platformPaymentPromise.findMany({
      where: { endedAt: null },
      include: { tenant: { select: { name: true, status: true, deletedAt: true } } },
    });
    if (rows.length === 0) return { paid: 0, expired: 0 };
    const subs = await this.admin.tenantSubscription.findMany({
      where: { tenantId: { in: rows.map((r) => r.tenantId) } },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    const { dues } = await computeDues(this.admin, subs, now);
    let paid = 0;
    let expired = 0;
    for (const p of rows) {
      try {
        const gone = !!p.tenant.deletedAt || p.tenant.status === 'cancelled';
        const due = dues.get(p.tenantId);
        const owes = !!due?.overdue || !!due?.addons.some((a) => a.overdue);
        if (gone || !owes) {
          const { count } = await this.admin.platformPaymentPromise.updateMany({
            where: { id: p.id, endedAt: null },
            data: { endedAt: now, endedReason: gone ? 'removed' : 'paid' },
          });
          if (count && !gone) paid += 1;
          continue;
        }
        if (promisePausesOn(p.until, now)) continue;
        const { count } = await this.admin.platformPaymentPromise.updateMany({
          where: { id: p.id, endedAt: null },
          data: { endedAt: now, endedReason: 'expired' },
        });
        if (!count) continue;
        expired += 1;
        const o = due!.overdue;
        const owed =
          (o ? (o.pendingAmount > 0 ? o.pendingAmount : o.amount) : 0) +
          due!.addons.reduce((sum, a) => sum + (a.overdue?.amount ?? 0), 0);
        await this.admin.superAdminNotification.create({
          data: {
            type: 'platform_dunning.promise_expired',
            title: `${p.tenant.name} no ha pagado en la fecha prometida`,
            body:
              `Prometió pagar antes del ${formatDateLong(madridDayDate(dateColumnDay(p.until)))} ` +
              `(${p.reason}). Debe ${formatEur(owed)}; ` +
              'los recordatorios siguen desde donde iban.',
            link: `/admin/tenants/${p.tenantId}?tab=payments`,
          },
        });
      } catch (err) {
        this.logger.error(
          `Promesas de pago: fallo con el tenant ${p.tenantId}: ${(err as Error).message}`,
        );
      }
    }
    return { paid, expired };
  }
}
