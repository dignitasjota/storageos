import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { madridDayKey, redsysCardExpiry } from '@storageos/shared';

import { isUniqueViolation } from '../../../common/prisma-errors';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { EmailService } from '../../email/email.service';
import { readableCardError } from '../platform-dunning-message';
import { PlatformDunningService } from '../platform-dunning.service';

import {
  cardExpiryNoticeMessage,
  chargeFailedNoticeMessage,
} from './platform-redsys-card-notice-message';
import { nextAutoChargeRun } from './platform-redsys-schedule';

import type { Env } from '../../../config/env.schema';
import type {
  PlatformRedsysCardNoticeDto,
  PlatformRedsysCardNoticeKind,
  PlatformRedsysCardNoticesDto,
  PlatformRedsysCardNoticesRunDto,
} from '@storageos/shared';

/** Una tarjeta caducada hace más de esto ya no se avisa (lo lleva el escalado). */
const EXPIRED_NOTICE_MAX_DAYS = 60;

/**
 * Avisos al tenant del cobro automático con la tarjeta guardada en el TPV de
 * la plataforma: correo al primer rechazo de una cuota (motivo en palabras y
 * día del reintento) y 30 días antes de que caduque la tarjeta (y al caducar).
 * Uno por tenant, tipo y clave (la cuota, o la tarjeta y su hito): se reserva
 * antes de enviar, así que dos réplicas o dos avisos del banco no lo repiten.
 * Con su interruptor en Recordatorios de impago (encendido por defecto).
 */
@Injectable()
export class PlatformRedsysCardNoticesService {
  private readonly logger = new Logger(PlatformRedsysCardNoticesService.name);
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

  async enabled(): Promise<boolean> {
    const row = await this.admin.platformRedsysSettings.findFirst({
      select: { cardNoticesEnabled: true },
    });
    return row?.cardNoticesEnabled ?? true;
  }

  async getSettings(): Promise<PlatformRedsysCardNoticesDto> {
    const [enabled, recent] = await Promise.all([this.enabled(), this.listRecent()]);
    return { enabled, recent };
  }

  async setEnabled(enabled: boolean): Promise<PlatformRedsysCardNoticesDto> {
    const row = await this.admin.platformRedsysSettings.findFirst({ select: { id: true } });
    if (row) {
      await this.admin.platformRedsysSettings.update({
        where: { id: row.id },
        data: { cardNoticesEnabled: enabled },
      });
    } else {
      await this.admin.platformRedsysSettings.create({ data: { cardNoticesEnabled: enabled } });
    }
    return this.getSettings();
  }

  async listRecent(limit = 30): Promise<PlatformRedsysCardNoticeDto[]> {
    const rows = await this.admin.platformRedsysCardNotice.findMany({
      orderBy: { sentAt: 'desc' },
      take: Math.min(Math.max(1, limit), 100),
      include: { tenant: { select: { name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      tenantName: r.tenant.name,
      kind: r.kind as PlatformRedsysCardNoticeKind,
      detail: r.detail,
      recipients: r.recipients,
      delivered: r.delivered,
      problem: r.problem,
      sentAt: r.sentAt.toISOString(),
    }));
  }

  // ------------------------------------------------------------- avisos

  /**
   * Primer rechazo del cobro automático de una cuota: el motivo, el día del
   * reintento y cómo pagar con otra tarjeta. Una vez por cuota (`periodEnd`).
   */
  async notifyChargeFailed(input: {
    tenantId: string;
    periodEnd: Date;
    reason: string;
    amount: number;
    retryFrom: Date | null;
    attemptsLeft: number;
  }): Promise<boolean> {
    if (!(await this.enabled())) return false;
    const [tenant, card] = await Promise.all([
      this.admin.tenant.findUnique({
        where: { id: input.tenantId },
        select: { name: true, billingEmail: true },
      }),
      this.admin.platformRedsysCard.findUnique({
        where: { tenantId: input.tenantId },
        select: { brand: true, last4: true },
      }),
    ]);
    if (!tenant) return false;
    const reason = readableCardError(input.reason) ?? 'el banco ha rechazado el cobro';
    const retryAt = input.retryFrom ? nextAutoChargeRun(input.retryFrom) : null;
    const message = chargeFailedNoticeMessage({
      tenantName: tenant.name,
      card: card ?? { brand: null, last4: null },
      amount: input.amount,
      reason,
      retryAt,
      attemptsLeft: input.attemptsLeft,
      link: `${this.webBaseUrl}/settings/saas-billing`,
    });
    return this.send({
      tenantId: input.tenantId,
      kind: 'charge_failed',
      key: input.periodEnd.toISOString(),
      detail: `${reason}${retryAt ? ` · reintento el ${dayEs(madridDayKey(retryAt))}` : ''}`,
      billingEmail: tenant.billingEmail,
      message,
    });
  }

  /**
   * Tarjetas guardadas que caducan en los próximos 30 días o ya caducaron, de
   * los tenants que se cobran solos con ellas: un aviso por tarjeta y hito.
   */
  async runExpiryNotices(now = new Date()): Promise<PlatformRedsysCardNoticesRunDto> {
    const result: PlatformRedsysCardNoticesRunDto = { expiring: 0, expired: 0 };
    if (!(await this.enabled())) return result;
    const today = madridDayKey(now);
    const cards = await this.admin.platformRedsysCard.findMany({
      where: {
        expMonth: { not: null },
        expYear: { not: null },
        tenant: {
          deletedAt: null,
          billingExempt: false,
          status: { not: 'cancelled' },
          subscription: { billingMode: 'redsys' },
        },
      },
      include: {
        tenant: {
          select: {
            name: true,
            billingEmail: true,
            subscription: { select: { currentPeriodEnd: true } },
          },
        },
      },
      orderBy: { tenantId: 'asc' },
    });
    for (const card of cards) {
      const exp = redsysCardExpiry(card.expMonth, card.expYear, today);
      if (!exp || exp.state === 'ok') continue;
      if (exp.state === 'expired' && -exp.daysLeft > EXPIRED_NOTICE_MAX_DAYS) continue;
      const expired = exp.state === 'expired';
      const periodEnd = card.tenant.subscription?.currentPeriodEnd ?? null;
      const message = cardExpiryNoticeMessage({
        tenantName: card.tenant.name,
        card: { brand: card.brand, last4: card.last4 },
        expiresOn: exp.expiresOn,
        expired,
        nextChargeAt: periodEnd ? nextAutoChargeRun(periodEnd > now ? periodEnd : now) : null,
        link: `${this.webBaseUrl}/settings/saas-billing`,
      });
      try {
        const sent = await this.send({
          tenantId: card.tenantId,
          kind: expired ? 'card_expired' : 'card_expiring',
          key: cardKey(card.last4, exp.expiresOn),
          detail: `${expired ? 'Caducó' : 'Caduca'} el ${dayEs(exp.expiresOn)}`,
          billingEmail: card.tenant.billingEmail,
          message,
        });
        if (sent) result[expired ? 'expired' : 'expiring']++;
      } catch (err) {
        this.logger.error(
          `[redsys-platform] aviso de caducidad de ${card.tenantId}: ${(err as Error).message}`,
        );
      }
    }
    return result;
  }

  /**
   * Reserva el aviso (único por tenant, tipo y clave) y lo envía a los
   * destinatarios de los avisos de pago. False si ya se había enviado.
   */
  private async send(input: {
    tenantId: string;
    kind: PlatformRedsysCardNoticeKind;
    key: string;
    detail: string;
    billingEmail: string | null;
    message: { subject: string; html: string; text: string };
  }): Promise<boolean> {
    let id: string;
    try {
      const row = await this.admin.platformRedsysCardNotice.create({
        data: {
          tenantId: input.tenantId,
          kind: input.kind,
          key: input.key,
          detail: input.detail.slice(0, 300),
        },
        select: { id: true },
      });
      id = row.id;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
    const to = await this.dunning.recipients(input.tenantId, input.billingEmail);
    let delivered = 0;
    const problems: string[] = [];
    for (const address of to) {
      try {
        const res = await this.email.sendRendered({
          to: address,
          kind: 'card_notice',
          aboutTenantId: input.tenantId,
          ...input.message,
        });
        if (res.suppressed) problems.push(`${address}: ${res.suppressed}`);
        else delivered += 1;
      } catch (err) {
        problems.push(`${address}: no se ha podido enviar (${(err as Error).message})`);
      }
    }
    await this.admin.platformRedsysCardNotice.update({
      where: { id },
      data: {
        recipients: to.length,
        delivered,
        problem: to.length === 0 ? 'sin dirección' : problems.join('; ').slice(0, 500) || null,
      },
    });
    return true;
  }
}

/** `2026-12-31` → `31/12/2026`. */
function dayEs(key: string): string {
  const [y, m, d] = key.split('-');
  return `${d}/${m}/${y}`;
}

/** La tarjeta y su caducidad: una tarjeta nueva vuelve a avisarse. */
function cardKey(last4: string | null, expiresOn: string): string {
  return `${expiresOn.slice(0, 7)}:${last4 ?? '----'}`;
}
