import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  saasCancelEligibility,
  saasCancelIsDue,
  type SaasCancelRequestInput,
  type TenantSubscriptionDto,
} from '@storageos/shared';

import { formatDateLong } from '../../common/format';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { BillingSaasService } from './billing-saas.service';
import { assertStripeSubscriptionWritableInRecovery } from './stripe-subscription-guard';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';

/** Estados en los que una baja pedida sigue viva (y se aplica al vencer). */
const LIVE_STATUSES = ['active', 'past_due'] as const;

/**
 * Baja pedida por el tenant que paga el plan a mano (transferencia/efectivo).
 *
 * - Pedirla no da de baja: el servicio sigue hasta `currentPeriodEnd`.
 * - Si paga antes del fin, la petición se anula (lo hace `recordManualPayment`).
 * - Si vence sin pago, `applyDue` la aplica: la suscripción pasa a `cancelled`
 *   y el tenant a baja (mismo camino que la baja programada del super admin).
 */
@Injectable()
export class SaasCancelRequestService {
  private readonly logger = new Logger(SaasCancelRequestService.name);
  private readonly webBaseUrl: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly billing: BillingSaasService,
    private readonly email: EmailService,
    config: ConfigService<Env, true>,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true });
  }

  /** El tenant pide la baja (pago manual). Devuelve su suscripción actualizada. */
  async request(
    tenantId: string,
    userId: string,
    input: SaasCancelRequestInput,
    meta: RequestMeta,
  ): Promise<TenantSubscriptionDto> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: {
        plan: { select: { priceMonthly: true } },
        tenant: { select: { name: true, billingExempt: true, deletedAt: true } },
      },
    });
    if (!sub || sub.tenant.deletedAt) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'El tenant no tiene suscripción.',
      });
    }
    const elig = saasCancelEligibility({
      billingExempt: sub.tenant.billingExempt,
      billingMode: sub.billingMode,
      stripeSubscriptionId: sub.stripeSubscriptionId,
      planPriceMonthly: Number(sub.plan.priceMonthly.toString()),
      status: sub.status,
      alreadyRequested: sub.cancelRequestedAt != null,
    });
    if (!elig.ok) {
      const body = { code: elig.code, message: elig.message };
      throw elig.code === 'cancel_request_exists'
        ? new ConflictException(body)
        : new BadRequestException(body);
    }

    const reason = input.reason?.trim() || null;
    // Reclamo atómico: dos peticiones a la vez → solo una gana.
    const claimed = await this.admin.tenantSubscription.updateMany({
      where: {
        tenantId,
        cancelRequestedAt: null,
        billingMode: 'manual',
        stripeSubscriptionId: null,
        status: { in: [...LIVE_STATUSES] },
      },
      data: { cancelRequestedAt: new Date(), cancelRequestReason: reason },
    });
    if (claimed.count === 0) {
      throw new ConflictException({
        code: 'cancel_request_exists',
        message: 'Ya has pedido la baja. Puedes retirar la petición si cambias de idea.',
      });
    }

    const effectiveAt = sub.currentPeriodEnd;
    await this.audit.write({
      tenantId,
      userId,
      action: 'saas_billing.cancel_requested',
      entityType: 'TenantSubscription',
      entityId: sub.id,
      changes: { reason, effectiveAt: effectiveAt.toISOString() },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    await this.admin.superAdminNotification.create({
      data: {
        type: 'saas_cancel.requested',
        title: `${sub.tenant.name} pide darse de baja`,
        body: `Pago manual. Seguirá activo hasta el ${formatDateLong(effectiveAt)}, si no paga antes.${
          reason ? ` Motivo: ${reason}` : ''
        }`,
        link: `/admin/tenants/${tenantId}?tab=payments`,
      },
    });
    return this.billing.getCurrentSubscription(tenantId);
  }

  /** Retira la petición: el servicio sigue como antes. */
  async withdraw(
    tenantId: string,
    userId: string,
    meta: RequestMeta,
  ): Promise<TenantSubscriptionDto> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      tenantId,
      'retirar la baja de una suscripción de Stripe',
    );
    const res = await this.admin.tenantSubscription.updateMany({
      where: { tenantId, cancelRequestedAt: { not: null } },
      data: { cancelRequestedAt: null, cancelRequestReason: null },
    });
    if (res.count === 0) {
      throw new NotFoundException({
        code: 'no_cancel_request',
        message: 'No tienes ninguna petición de baja pendiente.',
      });
    }
    await this.audit.write({
      tenantId,
      userId,
      action: 'saas_billing.cancel_withdrawn',
      entityType: 'TenantSubscription',
      changes: {},
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.billing.getCurrentSubscription(tenantId);
  }

  /**
   * Aplica las bajas pedidas cuyo periodo ya venció sin pago. Idempotente: el
   * reclamo se hace sobre la misma petición, así que un pago que llegue a la vez
   * la anula y esta fila se salta. Devuelve cuántas se aplicaron.
   */
  async applyDue(now = new Date()): Promise<number> {
    const due = await this.admin.tenantSubscription.findMany({
      where: {
        cancelRequestedAt: { not: null },
        currentPeriodEnd: { lte: now },
        status: { in: [...LIVE_STATUSES] },
        billingMode: 'manual',
        stripeSubscriptionId: null,
        tenant: { deletedAt: null, billingExempt: false, status: { not: 'cancelled' } },
      },
      include: { tenant: { select: { id: true, name: true, billingEmail: true } } },
    });
    let applied = 0;
    for (const sub of due) {
      if (!saasCancelIsDue(sub.currentPeriodEnd, now)) continue;
      const requestedAt = sub.cancelRequestedAt;
      const reason = sub.cancelRequestReason;
      // Pidió la baja debiendo (el periodo ya había vencido al pedirla): se le
      // deja irse, pero como baja por impago y con la deuda anotada (antes la
      // deuda desaparecía y el motivo quedaba en «otro»). Se calcula antes de
      // cancelar, a la fecha en que la pidió.
      const owedWhenRequested =
        !!requestedAt && requestedAt.getTime() > sub.currentPeriodEnd.getTime();
      const debt = owedWhenRequested
        ? await this.billing.recordDebtAtCancel(sub.tenantId, requestedAt)
        : null;
      const claimed = await this.admin.tenantSubscription.updateMany({
        where: {
          id: sub.id,
          cancelRequestedAt: requestedAt,
          status: { in: [...LIVE_STATUSES] },
        },
        data: { status: 'cancelled', cancelRequestedAt: null, cancelRequestReason: null },
      });
      if (claimed.count === 0) {
        // Pagó o la retiró mientras tanto: no se fue debiendo.
        if (debt) {
          await this.admin.tenantSubscription.updateMany({
            where: { id: sub.id },
            data: {
              cancelledDebtAmount: null,
              cancelledDebtPeriods: null,
              cancelledDebtSince: null,
            },
          });
        }
        continue;
      }
      // Deja de cobrarse (add-ons a mano incluidos), igual que una baja del admin.
      await this.billing.stopAllCharging(sub.tenantId);
      await this.admin.tenant.updateMany({
        where: { id: sub.tenantId, status: { not: 'cancelled' } },
        data: debt
          ? { status: 'cancelled', canceledAt: now, churnReason: 'nonpayment' }
          : { status: 'cancelled', canceledAt: sub.currentPeriodEnd, churnReason: 'other' },
      });
      await this.audit.write({
        tenantId: sub.tenantId,
        userId: null,
        action: 'saas_billing.cancel_applied',
        entityType: 'TenantSubscription',
        entityId: sub.id,
        changes: {
          requestedAt: requestedAt?.toISOString() ?? null,
          reason,
          effectiveAt: sub.currentPeriodEnd.toISOString(),
          ...(debt ? { debt: debt.amount, debtPeriods: debt.periods, nonpayment: true } : {}),
        },
        ipAddress: null,
        userAgent: null,
      });
      applied += 1;
      await this.notifyTenant(
        sub.tenantId,
        sub.tenant.name,
        sub.tenant.billingEmail,
        sub.currentPeriodEnd,
      );
    }
    if (applied > 0) this.logger.log(`Bajas pedidas aplicadas: ${applied}`);
    return applied;
  }

  /** Aviso de la baja efectiva a los propietarios (best-effort). */
  private async notifyTenant(
    tenantId: string,
    name: string,
    billingEmail: string | null,
    endedAt: Date,
  ): Promise<void> {
    try {
      const owners = await this.admin.user.findMany({
        where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
        select: { email: true },
      });
      const to = [
        ...new Set(
          [billingEmail, ...owners.map((o) => o.email)]
            .filter((e): e is string => !!e)
            .map((e) => e.toLowerCase()),
        ),
      ];
      const when = formatDateLong(endedAt);
      const subject = 'Tu suscripción de TrasterOS ha terminado';
      const text = [
        `Hola,`,
        ``,
        `Según tu petición, la suscripción de ${name} en TrasterOS terminó el ${when}, al acabar el periodo que ya tenías pagado.`,
        `Tus datos se conservan. Si quieres volver, puedes contratar de nuevo desde ${this.webBaseUrl}/settings/saas-billing.`,
        ``,
        `El equipo de TrasterOS`,
      ].join('\n');
      const html = `<p>Hola,</p><p>Según tu petición, la suscripción de <strong>${escapeHtml(name)}</strong> en TrasterOS terminó el ${when}, al acabar el periodo que ya tenías pagado.</p><p>Tus datos se conservan. Si quieres volver, puedes contratar de nuevo desde <a href="${this.webBaseUrl}/settings/saas-billing">tu suscripción</a>.</p><p>El equipo de TrasterOS</p>`;
      for (const addr of to) {
        await this.email.sendRendered({
          to: addr,
          subject,
          html,
          text,
          kind: 'plan_cancelled',
          aboutTenantId: tenantId,
        });
      }
    } catch (err) {
      this.logger.warn(
        `Aviso de baja efectiva no enviado (${tenantId}): ${(err as Error).message}`,
      );
    }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
