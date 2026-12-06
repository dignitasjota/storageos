import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { madridDayKey, RENEWAL_NOTICE_DEFAULT_DAYS, renewalNoticeDue } from '@storageos/shared';

import { isUniqueViolation } from '../../common/prisma-errors';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { PlatformDunningService } from './platform-dunning.service';
import { renewalNoticeMessage } from './platform-renewal-notice-message';
import {
  computeDues,
  DUE_SUBSCRIPTION_INCLUDE,
  type DueSubscriptionRow,
} from './subscription-due.loader';

import type { SubscriptionDue } from './platform-due';
import type { Env } from '../../config/env.schema';
import type {
  PlatformRenewalNoticeDto,
  PlatformRenewalNoticeRunDto,
  PlatformRenewalNoticeSettingsDto,
  UpdatePlatformRenewalNoticeInput,
} from '@storageos/shared';

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Aviso de renovación a quien paga la suscripción a mano (transferencia,
 * efectivo…): N días antes de que venza el periodo pagado, un correo con lo
 * que toca (la cuota de la deuda única, con su cupón y el IVA) y cómo pagarlo
 * (lo mismo que dicen los recordatorios de impago). Uno por periodo y tenant.
 *
 * No a quien no le toca: exentos, en prueba o en solo lectura, suspendidos,
 * bajas (pedidas o programadas antes del vencimiento), el negocio propio y
 * quien paga por Stripe, SEPA o con la tarjeta guardada (se les cobra solo).
 */
@Injectable()
export class PlatformRenewalNoticeService {
  private readonly logger = new Logger(PlatformRenewalNoticeService.name);
  private readonly webBaseUrl: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    private readonly dunning: PlatformDunningService,
    config: ConfigService<Env, true>,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  // ------------------------------------------------------------- ajustes

  private async loadSettings() {
    const row = await this.admin.platformRenewalNoticeSettings.findFirst();
    if (row) return row;
    // Un único registro (índice único): si otra lectura lo crea a la vez, se usa ese.
    return this.admin.platformRenewalNoticeSettings
      .create({ data: { daysBefore: RENEWAL_NOTICE_DEFAULT_DAYS } })
      .catch(async (err) => {
        if (!isUniqueViolation(err)) throw err;
        return this.admin.platformRenewalNoticeSettings.findFirstOrThrow();
      });
  }

  async getSettings(): Promise<PlatformRenewalNoticeSettingsDto> {
    const s = await this.loadSettings();
    return { enabled: s.enabled, daysBefore: s.daysBefore, updatedAt: s.updatedAt.toISOString() };
  }

  async updateSettings(
    input: UpdatePlatformRenewalNoticeInput,
  ): Promise<PlatformRenewalNoticeSettingsDto> {
    const s = await this.loadSettings();
    const row = await this.admin.platformRenewalNoticeSettings.update({
      where: { id: s.id },
      data: {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.daysBefore !== undefined ? { daysBefore: input.daysBefore } : {}),
      },
    });
    return {
      enabled: row.enabled,
      daysBefore: row.daysBefore,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Los últimos avisos enviados (para la pantalla). */
  async listRecent(limit = 30): Promise<PlatformRenewalNoticeDto[]> {
    const rows = await this.admin.platformRenewalNotice.findMany({
      orderBy: { sentAt: 'desc' },
      take: Math.min(Math.max(1, limit), 100),
      include: { tenant: { select: { name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      tenantName: r.tenant.name,
      periodEnd: r.periodEnd.toISOString(),
      amount: Number(r.amount),
      recipients: r.recipients,
      delivered: r.delivered,
      problem: r.problem,
      sentAt: r.sentAt.toISOString(),
    }));
  }

  // ------------------------------------------------------------- envío

  /**
   * Avisa a quien le toca hoy. Lo hacen la tarea diaria y «Enviar ahora» (con
   * el aviso apagado no hace nada salvo `force`). Cada tenant por su lado.
   */
  async run(
    now = new Date(),
    opts: { force?: boolean } = {},
  ): Promise<PlatformRenewalNoticeRunDto> {
    const result: PlatformRenewalNoticeRunDto = { sent: 0, alreadyNotified: 0, undelivered: 0 };
    const settings = await this.loadSettings();
    if (!settings.enabled && !opts.force) return result;
    const own = await this.admin.platformBillingSettings.findFirst({
      select: { ownTenantId: true },
    });
    const until = new Date(now.getTime() + (settings.daysBefore + 1) * DAY);
    const rows = await this.admin.tenantSubscription.findMany({
      where: {
        billingMode: 'manual',
        status: 'active',
        stripeSubscriptionId: null,
        cancelRequestedAt: null,
        cancelAtPeriodEnd: false,
        currentPeriodEnd: { gt: now, lte: until },
        tenant: {
          status: 'active',
          billingExempt: false,
          deletedAt: null,
          ...(own?.ownTenantId ? { id: { not: own.ownTenantId } } : {}),
        },
      },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (rows.length === 0) return result;
    const today = madridDayKey(now);
    const due = rows.filter((r) =>
      renewalNoticeDue(madridDayKey(r.currentPeriodEnd), today, settings.daysBefore),
    );
    if (due.length === 0) return result;
    const { dues } = await computeDues(this.admin, due, now);

    for (const row of due) {
      try {
        const d = dues.get(row.tenantId);
        const charge = d?.nextCharge;
        // Sin cuota que pagar (plan gratis), o se va antes del vencimiento.
        if (!d || !charge || charge.total <= 0) continue;
        const outcome = await this.notifyOne(row, d, now);
        if (outcome === 'already') result.alreadyNotified += 1;
        else if (outcome === 'undelivered') result.undelivered += 1;
        else if (outcome === 'sent') result.sent += 1;
      } catch (err) {
        this.logger.error(`Aviso de renovación de ${row.tenantId}: ${(err as Error).message}`);
      }
    }
    return result;
  }

  private async notifyOne(
    row: DueSubscriptionRow,
    due: SubscriptionDue,
    now: Date,
  ): Promise<'sent' | 'undelivered' | 'already'> {
    const charge = due.nextCharge!;
    // Extras aparte que vencen antes que la cuota (y aún no están vencidos).
    const addons = due.addons
      .filter(
        (a) =>
          !a.overdue &&
          a.nextChargeAt &&
          // Con la baja programada no hay más cobros.
          !(a.cancelAt && a.nextChargeAt.getTime() >= a.cancelAt.getTime()) &&
          a.nextChargeAt.getTime() > now.getTime() &&
          a.nextChargeAt.getTime() <= row.currentPeriodEnd.getTime() + DAY,
      )
      .map((a) => ({ name: a.name, amount: a.monthly, date: a.nextChargeAt! }));
    const amount = round2(charge.total + addons.reduce((s, a) => s + a.amount, 0));

    // Reserva el aviso de este periodo: una vez por periodo y tenant (también
    // entre réplicas y si se pulsa «Enviar ahora» el mismo día).
    let claimId: string;
    try {
      const claim = await this.admin.platformRenewalNotice.create({
        data: { tenantId: row.tenantId, periodEnd: row.currentPeriodEnd, amount, sentAt: now },
        select: { id: true },
      });
      claimId = claim.id;
    } catch (err) {
      if (isUniqueViolation(err)) return 'already';
      throw err;
    }

    try {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: row.tenantId },
        select: { billingEmail: true, slug: true },
      });
      const to = await this.dunning.recipients(row.tenantId, tenant?.billingEmail ?? null);
      const message = renewalNoticeMessage({
        tenantName: row.tenant.name,
        planName: row.plan.name,
        periodEnd: row.currentPeriodEnd,
        periodMonths: due.periodMonths,
        lines: charge.lines.map((l) => ({ label: l.label, amount: l.amount })),
        total: charge.total,
        addons,
        payment: await this.dunning.paymentOptions(
          'manual',
          `TrasterOS ${tenant?.slug ?? row.tenant.name}`,
        ),
        link: `${this.webBaseUrl}/settings/saas-billing`,
      });
      let delivered = 0;
      const problems: string[] = [];
      for (const address of to) {
        try {
          const res = await this.email.sendRendered({
            to: address,
            kind: 'renewal_notice',
            aboutTenantId: row.tenantId,
            ...message,
          });
          if (res.suppressed) problems.push(`${address}: ${res.suppressed}`);
          else delivered += 1;
        } catch (err) {
          problems.push(`${address}: no se ha podido enviar (${(err as Error).message})`);
        }
      }
      await this.admin.platformRenewalNotice.update({
        where: { id: claimId },
        data: {
          recipients: to.length,
          delivered,
          problem: to.length === 0 ? 'Sin dirección' : problems.join('; ') || null,
        },
      });
      return delivered > 0 ? 'sent' : 'undelivered';
    } catch (err) {
      // Un fallo inesperado libera el periodo: se intenta otra vez mañana.
      await this.admin.platformRenewalNotice
        .delete({ where: { id: claimId } })
        .catch(() => undefined);
      throw err;
    }
  }
}
