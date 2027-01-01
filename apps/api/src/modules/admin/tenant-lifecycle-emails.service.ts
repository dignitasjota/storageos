import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import {
  BASIC_PLAN_SLUG,
  chargeCycleFor,
  computeSubscriptionCharge,
  DEMO_TENANT_TAG,
  escapeMarkdownText,
  EXPIRED_READ_ONLY_DAYS,
  EXTRA_UNITS_ADDON_SLUG,
  extraUnitsFor,
  quoteOfferEmailLines,
  renderAdminEmail,
  SUSPENSION_NOTICE_DAYS,
  SUSPENSION_WEB_OFFLINE_DAYS,
  suspensionDays,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { linkSecrets, type LinkKeys } from '../../common/crypto/link-keys';
import { formatDateLong, formatEur, todayInTimezone } from '../../common/format';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { platformNewsOptOutsFor } from '../../common/marketing/platform-news-opt-out';
import { platformUnsubscribeFooter } from '../../common/marketing/platform-unsubscribe';
import { unsubscribeKey } from '../../common/marketing/unsubscribe-token';
import { withWildcardSubdomains } from '../../common/platform-subdomains';
import { tenantReadiness } from '../../common/tenant-readiness';
import { tenantPublicUrl } from '../../common/tenant-web-origin';
import { AuditService } from '../auth/audit.service';
import { AuthService, TENANT_OWNER_VERIFIED } from '../auth/auth.service';
import { billableUnits } from '../billing-saas/billable-units';
import { promisePausesOn } from '../billing-saas/platform-payment-promises.service';
import { platformPricing } from '../billing-saas/platform-pricing';
import { assignedCouponOf } from '../billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { alertSettingsRow } from './alert-settings-row';
import { PlatformEmailTemplatesService } from './platform-email-templates.service';

import type { Env } from '../../config/env.schema';
import type {
  AdminQuoteDto,
  TenantLifecycleRunResultDto,
  TenantLifecycleSettingsDto,
} from '@storageos/shared';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Si no se puede calcular la cuota, el correo habla de «el precio de tu plan». */
const QUOTE_FALLBACK = 'el precio de tu plan';

/** Días de aviso antes de pasar del plan gratuito a Basic. */
const FREE_PLAN_NOTICE_DAYS = 30;

/** Días tras el registro a los que se borra una cuenta que nunca se activó. */
const UNVERIFIED_PURGE_DAYS = 30;

/** Días tras el alta (o la activación) más allá de los cuales ya no se manda ayuda para arrancar. */
const ACTIVATION_MAX_DAYS = 14;

/** Hitos del trial: cada uno se manda una vez por prueba (la clave lleva la fecha de fin). */
const TRIAL_MILESTONES = [
  { type: 'trial_t7', days: 7 },
  { type: 'trial_t3', days: 3 },
  { type: 'trial_t1', days: 1 },
] as const;

/** Día (YYYY-MM-DD) de una fecha en hora de España. */
function madridDay(date: Date): string {
  return todayInTimezone('Europe/Madrid', date).toISOString().slice(0, 10);
}

/** Días naturales (hora de España) desde `from` hasta `to`. */
function naturalDaysBetween(from: Date, to: Date): number {
  return Math.round((Date.parse(madridDay(to)) - Date.parse(madridDay(from))) / DAY_MS);
}

/** Lo que queda de prueba, en palabras («3 días», «1 día», «unas horas»). */
function remainingText(daysLeft: number): string {
  if (daysLeft <= 0) return 'unas horas';
  return daysLeft === 1 ? '1 día' : `${daysLeft} días`;
}

type RunOpts = { dryRun?: boolean };

interface Counts {
  facilities: number;
  customers: number;
  invoices: number;
}

/** Remitente de un correo de la prueba: el comercial que lleva la cuenta. */
export interface EmailSenderOverride {
  fromName: string;
  replyTo: { email: string; name?: string };
  signature?: string;
}

interface EmailTemplate {
  subject: string;
  html: string;
  text: string;
}

/**
 * Emails automáticos de ciclo de vida al OWNER del tenant: bienvenida (alta),
 * recordatorios de trial por expirar (7/3/1 días) y aviso de pago fallido
 * (past_due). Los dispara un cron diario; cada tipo se manda UNA vez por tenant
 * (idempotencia en `tenant_lifecycle_emails`, UNIQUE tenant+type). El envío va
 * a la cola BullMQ `email` (el worker la procesa en prod). Config en el
 * singleton `platform_alert_settings` (reutilizado, junto a las alertas).
 */
@Injectable()
export class TenantLifecycleEmailsService {
  private readonly logger = new Logger(TenantLifecycleEmailsService.name);
  private readonly billingUrl: string;
  private readonly webBaseUrl: string;
  private readonly apiBaseUrl: string;
  private readonly unsubscribeKey: LinkKeys;

  constructor(
    private readonly admin: PrismaAdminService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    config: ConfigService<Env, true>,
    private readonly audit: AuditService,
    private readonly templates: PlatformEmailTemplatesService,
    private readonly auth: AuthService,
    private readonly notifications: NotificationsService,
  ) {
    this.billingUrl = `${config.get('WEB_BASE_URL', { infer: true })}/settings/saas-billing`;
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.apiBaseUrl = config.get('API_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.unsubscribeKey = unsubscribeKey(linkSecrets(config));
  }

  /**
   * Evalúa las categorías activas y encola los emails pendientes. Idempotente:
   * solo actúa sobre tenants sin la fila del tipo correspondiente, y registra la
   * fila (UNIQUE tenant+type) antes de encolar. Si el singleton no tiene
   * `lifecycleEnabled`, es no-op.
   */
  async run(opts: RunOpts = {}): Promise<TenantLifecycleRunResultDto> {
    const dry = !!opts.dryRun;
    const settings = await this.admin.platformAlertSettings.findFirst();
    const on = !!settings?.lifecycleEnabled;
    const flag = (k: keyof TenantLifecycleSettingsDto) => on && !!settings?.[k];
    const result: TenantLifecycleRunResultDto = {
      welcome: 0,
      trialReminders: 0,
      pastDue: 0,
      // La prueba vence aunque los correos estén apagados (el correo, no).
      trialsEnded: await this.expireTrials(flag('sendTrialEnded'), new Date(), dry),
      // El paso del plan gratuito a Basic va siempre (el aviso es lo que da el plazo).
      freePlanMoves: await this.runFreePlanTransition(new Date(), dry, flag('sendFreePlan')),
      // Y la suspensión de quien lleva 30 días en solo lectura sin pagar.
      readOnlySuspended: await this.suspendLongReadOnly(new Date(), dry),
      suspensionNotices: 0,
      activationNudges: 0,
    };
    // Cada correo con su interruptor; el general los apaga todos (las cuentas
    // cambian de estado igualmente).
    if (flag('sendSuspension'))
      result.suspensionNotices = await this.runSuspensionNotices(new Date(), dry);
    if (flag('sendWelcome')) result.welcome = await this.runWelcome(dry);
    if (flag('sendTrialReminders'))
      result.trialReminders = await this.runTrialReminders(new Date(), dry);
    if (flag('sendActivation'))
      result.activationNudges = await this.runActivationNudges(new Date(), dry);

    if (!dry && result.welcome + result.trialReminders > 0) {
      this.logger.log(
        `tenant-lifecycle: encolados welcome=${result.welcome} trial=${result.trialReminders}`,
      );
    }
    return result;
  }

  /** Interruptores de los correos automáticos (con lo que valen si aún no hay fila). */
  async getSettings(): Promise<TenantLifecycleSettingsDto> {
    const s = await this.admin.platformAlertSettings.findFirst();
    return {
      lifecycleEnabled: s?.lifecycleEnabled ?? false,
      sendWelcome: s?.sendWelcome ?? true,
      sendActivation: s?.sendActivation ?? true,
      sendTrialReminders: s?.sendTrialReminders ?? true,
      sendTrialEnded: s?.sendTrialEnded ?? true,
      sendFreePlan: s?.sendFreePlan ?? true,
      sendSuspension: s?.sendSuspension ?? true,
      sendUnverified: s?.sendUnverified ?? true,
      sendExtraTrial: s?.sendExtraTrial ?? true,
    };
  }

  /** Guarda solo los interruptores (no toca el resto de ajustes de las alertas). */
  async updateSettings(input: TenantLifecycleSettingsDto): Promise<TenantLifecycleSettingsDto> {
    const row = await alertSettingsRow(this.admin);
    await this.admin.platformAlertSettings.update({ where: { id: row.id }, data: input });
    return this.getSettings();
  }

  /** ¿Sale este tipo de correo? (el general y el suyo). */
  private async switchOn(key: keyof TenantLifecycleSettingsDto): Promise<boolean> {
    const s = await this.getSettings();
    return s.lifecycleEnabled && s[key];
  }

  /**
   * Pruebas vencidas sin pagar: la cuenta pasa a solo lectura (suscripción
   * `expired`, mismo plan) hasta que elija cómo pagar; sus inquilinos y su web
   * siguen funcionando. Una prueba que ya pagó (su suscripción está activa) solo
   * sale de `trial`.
   */
  async expireTrials(sendEmail: boolean, now = new Date(), dryRun = false): Promise<number> {
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'trial',
        trialEndsAt: { lt: now },
      },
      select: {
        id: true,
        name: true,
        trialEndsAt: true,
        subscription: {
          select: {
            status: true,
            billingMode: true,
            plan: { select: { slug: true, name: true } },
          },
        },
      },
    });
    let ended = 0;
    for (const t of tenants) {
      if (dryRun) {
        ended += 1;
        continue;
      }
      try {
        ended += await this.expireOneTrial(t, sendEmail, now);
      } catch (err) {
        this.logger.error(
          `tenant-lifecycle: fin de la prueba de ${t.id}: ${(err as Error).message}`,
        );
      }
    }
    if (ended > 0 && !dryRun) this.logger.log(`tenant-lifecycle: ${ended} pruebas vencidas`);
    return ended;
  }

  private async expireOneTrial(
    t: {
      id: string;
      name: string;
      trialEndsAt: Date | null;
      subscription: {
        status: string;
        billingMode: string;
        plan: { slug: string; name: string };
      } | null;
    },
    sendEmail: boolean,
    now: Date,
  ): Promise<number> {
    // Ya paga (o el cobro de Stripe está en curso con su propio impago), o ya
    // eligió cómo pagar (domiciliación o tarjeta guardada): no pasa a solo
    // lectura, el cobro sale solo.
    const paid = t.subscription?.status === 'active' || t.subscription?.status === 'past_due';
    const willCharge =
      t.subscription?.billingMode === 'sepa' || t.subscription?.billingMode === 'redsys';
    // Solo la primera ejecución cambia el estado (otra réplica ve count 0), y
    // no si alguien le amplió la prueba entretanto.
    const { count } = await this.admin.tenant.updateMany({
      where: { id: t.id, status: 'trial', trialEndsAt: { lt: now } },
      data: { status: 'active', trialEndsAt: null },
    });
    if (count === 0) return 0;
    if (!paid) {
      await this.admin.tenantSubscription.updateMany({
        where: { tenantId: t.id, status: { notIn: ['active', 'past_due'] } },
        data: { status: willCharge ? 'active' : 'expired' },
      });
    }
    await this.audit
      .write({
        tenantId: t.id,
        userId: null,
        action: 'tenant.trial_expired',
        entityType: 'Tenant',
        entityId: t.id,
        changes: { plan: t.subscription?.plan.slug ?? null, readOnly: !paid && !willCharge },
        ipAddress: null,
        userAgent: null,
      })
      .catch(() => undefined);
    if (!paid && !willCharge) {
      await this.notifications
        .create(t.id, {
          type: 'billing.trial_ended',
          title: 'Tu prueba ha terminado',
          body: 'Tu cuenta está en solo lectura hasta que elijas cómo pagar.',
          link: '/settings/saas-billing',
        })
        .catch(() => undefined);
    }
    if (sendEmail && !paid && !willCharge) {
      const quote = await this.monthlyQuote(t.id).catch(() => null);
      // Una clave por prueba (lleva el día en que terminaba): si se le reabre
      // la prueba y vuelve a vencer, se le avisa otra vez.
      const type = `trial_ended:${madridDay(t.trialEndsAt ?? now)}`;
      await this.dispatch(
        t.id,
        type,
        await this.templates.render('trial_ended', {
          empresa: t.name,
          plan: t.subscription?.plan.name ?? '',
          importe: quote?.label ?? QUOTE_FALLBACK,
          enlace_pago: this.billingUrl,
        }),
      ).catch(() => false);
    }

    return 1;
  }

  /**
   * Fin del plan gratuito: a cada cuenta se le avisa una vez con 30 días y ese
   * día pasa a Basic. Si para entonces no ha elegido cómo pagar, queda en solo
   * lectura (como una prueba vencida) hasta que pague.
   */
  async runFreePlanTransition(now = new Date(), dryRun = false, sendEmail = true): Promise<number> {
    const [free, basic] = await Promise.all([
      this.admin.subscriptionPlan.findUnique({ where: { slug: 'free' }, select: { id: true } }),
      this.admin.subscriptionPlan.findUnique({
        where: { slug: BASIC_PLAN_SLUG },
        select: { id: true, name: true, isActive: true },
      }),
    ]);
    if (!free || !basic?.isActive) return 0;
    // Quien ya salió del plan gratuito no conserva la fecha del paso.
    if (!dryRun) {
      await this.admin.tenant.updateMany({
        where: { freePlanEndsAt: { not: null }, subscription: { planId: { not: free.id } } },
        data: { freePlanEndsAt: null },
      });
    }
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: { in: ['active', 'trial'] },
        subscription: { planId: free.id },
      },
      select: { id: true, name: true, freePlanEndsAt: true },
    });
    let moved = 0;
    for (const t of tenants) {
      try {
        if (dryRun) {
          if (!t.freePlanEndsAt || t.freePlanEndsAt <= now) moved += 1;
          continue;
        }
        if (!t.freePlanEndsAt) {
          const endsAt = new Date(now.getTime() + FREE_PLAN_NOTICE_DAYS * DAY_MS);
          const { count } = await this.admin.tenant.updateMany({
            where: { id: t.id, freePlanEndsAt: null },
            data: { freePlanEndsAt: endsAt },
          });
          if (count === 0) continue;
          const [units, quote] = await Promise.all([
            billableUnits(this.admin, t.id),
            this.monthlyQuote(t.id, BASIC_PLAN_SLUG),
          ]);
          const fecha = formatDateLong(endsAt);
          await this.notifications
            .create(t.id, {
              type: 'billing.free_plan_ending',
              title: `El ${fecha} tu cuenta pasa al plan Basic`,
              body: `Serán ${quote.label}, IVA incluido. Elige cómo pagar antes para seguir sin cortes.`,
              link: '/settings/saas-billing',
            })
            .catch(() => undefined);
          if (sendEmail) {
            await this.dispatch(
              t.id,
              'free_plan_notice',
              await this.templates.render('free_plan_notice', {
                empresa: t.name,
                fecha,
                trasteros: String(units),
                importe: quote.label,
                enlace_pago: this.billingUrl,
              }),
            ).catch(() => false);
          }
          moved += 1;
          continue;
        }
        if (t.freePlanEndsAt > now) continue;
        // Ya toca: pasa a Basic y, sin pagar, queda en solo lectura.
        const { count } = await this.admin.tenantSubscription.updateMany({
          where: { tenantId: t.id, planId: free.id },
          data: {
            planId: basic.id,
            status: 'expired',
            currentPeriodStart: now,
            currentPeriodEnd: now,
          },
        });
        if (count === 0) continue;
        await this.admin.tenant.update({
          where: { id: t.id },
          data: { freePlanEndsAt: null, status: 'active', trialEndsAt: null },
        });
        const quote = await this.monthlyQuote(t.id);
        await this.audit
          .write({
            tenantId: t.id,
            userId: null,
            action: 'tenant.free_plan_ended',
            entityType: 'Tenant',
            entityId: t.id,
            changes: { previousPlan: 'free', newPlan: BASIC_PLAN_SLUG },
            ipAddress: null,
            userAgent: null,
          })
          .catch(() => undefined);
        await this.notifications
          .create(t.id, {
            type: 'billing.free_plan_ended',
            title: 'Tu cuenta ha pasado al plan Basic',
            body: 'Está en solo lectura hasta que elijas cómo pagar.',
            link: '/settings/saas-billing',
          })
          .catch(() => undefined);
        if (sendEmail) {
          await this.dispatch(
            t.id,
            'free_plan_ended',
            await this.templates.render('free_plan_ended', {
              empresa: t.name,
              importe: quote.label,
              enlace_pago: this.billingUrl,
            }),
          ).catch(() => false);
        }
        moved += 1;
      } catch (err) {
        this.logger.warn(`tenant-lifecycle: fin del plan gratuito de ${t.id}: ${String(err)}`);
      }
    }
    return moved;
  }

  /**
   * Solo lectura sin pagar durante 30 días (desde el fin de la prueba o del
   * plan gratuito): la cuenta se suspende como un impago (su web acaba
   * cerrándose y se retienen los cobros a sus inquilinos) hasta que pague.
   */
  async suspendLongReadOnly(now = new Date(), dryRun = false): Promise<number> {
    const cutoff = new Date(now.getTime() - EXPIRED_READ_ONLY_DAYS * DAY_MS);
    const billing = await this.admin.platformBillingSettings.findFirst({
      select: { ownTenantId: true },
    });
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        status: 'expired',
        currentPeriodEnd: { lt: cutoff },
        tenant: {
          status: 'active',
          deletedAt: null,
          billingExempt: false,
          // Una cuenta que nunca se activó no se suspende «por impago»: se borra.
          users: { some: { role: 'owner', emailVerifiedAt: { not: null } } },
        },
        // El negocio propio de la plataforma (emite las facturas) nunca.
        ...(billing?.ownTenantId ? { tenantId: { not: billing.ownTenantId } } : {}),
      },
      select: { tenantId: true, billingMode: true, tenant: { select: { name: true } } },
    });
    if (subs.length === 0) return 0;
    // Ya está pagando: orden de domiciliación firmada (la remesa aún no se ha
    // presentado o está en el banco) o un cobro con tarjeta en curso. Eso no
    // es seguir sin pagar: no se suspende (se avisa al super admin).
    const ids = subs.map((s) => s.tenantId);
    const [mandates, inBank, charging] = await Promise.all([
      this.admin.platformSepaMandate.findMany({
        where: { tenantId: { in: ids }, status: 'active', signatureStatus: { not: 'pending' } },
        select: { tenantId: true },
      }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: {
          tenantId: { in: ids },
          itemStatus: 'pending',
          remittance: { status: { not: 'cancelled' } },
        },
        select: { tenantId: true },
      }),
      this.admin.platformRedsysOrder.findMany({
        where: {
          tenantId: { in: ids },
          status: 'charging',
          createdAt: { gte: new Date(now.getTime() - 2 * DAY_MS) },
        },
        select: { tenantId: true },
      }),
    ]);
    const paying = new Set([...mandates, ...inBank, ...charging].map((r) => r.tenantId));
    // Sin un aviso enviado (correos apagados o sin destinatario) no se
    // suspende: lo decide una persona.
    const warned = new Set(
      (
        await this.admin.tenantLifecycleEmail.findMany({
          where: {
            tenantId: { in: ids },
            OR: [
              { type: { startsWith: 'trial_ended' } },
              { type: { startsWith: 'free_plan_ended' } },
            ],
          },
          select: { tenantId: true },
        })
      ).map((r) => r.tenantId),
    );
    // Con una promesa de pago vigente no se le suspende.
    const promised = await this.pausedByPromise(ids, now);
    let suspended = 0;
    for (const s of subs) {
      if (promised.has(s.tenantId)) continue;
      try {
        if (dryRun) {
          if (!paying.has(s.tenantId) && warned.has(s.tenantId)) suspended += 1;
          continue;
        }
        if (paying.has(s.tenantId)) {
          await this.notifyReadOnlyPaying(s.tenantId, s.tenant.name, now);
          continue;
        }
        if (!warned.has(s.tenantId)) {
          await this.notifyReadOnlyUnwarned(s.tenantId, s.tenant.name, now);
          continue;
        }
        const { count } = await this.admin.tenant.updateMany({
          where: { id: s.tenantId, status: 'active', deletedAt: null },
          data: { status: 'suspended', churnReason: 'nonpayment', canceledAt: now },
        });
        if (count === 0) continue;
        suspended += 1;
        await this.audit
          .write({
            tenantId: s.tenantId,
            userId: null,
            action: 'tenant.read_only_suspended',
            entityType: 'Tenant',
            entityId: s.tenantId,
            changes: { days: EXPIRED_READ_ONLY_DAYS },
            ipAddress: null,
            userAgent: null,
          })
          .catch(() => undefined);
        await this.admin.superAdminNotification
          .create({
            data: {
              type: 'platform_dunning.suspended',
              title: `${s.tenant.name} suspendido: ${EXPIRED_READ_ONLY_DAYS} días en solo lectura sin pagar`,
              body: 'Terminó la prueba (o el plan gratuito) y no ha elegido cómo pagar.',
              link: `/admin/tenants/${s.tenantId}?tab=payments`,
            },
          })
          .catch(() => undefined);
      } catch (err) {
        this.logger.error(
          `tenant-lifecycle: no se ha podido revisar el solo lectura de ${s.tenantId}: ${(err as Error).message}`,
        );
      }
    }
    if (suspended > 0 && !dryRun) {
      this.logger.log(`tenant-lifecycle: ${suspended} cuentas en solo lectura suspendidas`);
    }
    return suspended;
  }

  /** Más de 30 días en solo lectura sin ningún aviso: uno por semana al super admin. */
  private async notifyReadOnlyUnwarned(tenantId: string, name: string, now: Date): Promise<void> {
    const link = `/admin/tenants/${tenantId}?tab=payments`;
    const type = 'platform_dunning.read_only_unwarned';
    const already = await this.admin.superAdminNotification.findFirst({
      where: { type, link, createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } },
      select: { id: true },
    });
    if (already) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type,
          title: `${name} lleva más de ${EXPIRED_READ_ONLY_DAYS} días en solo lectura sin haber recibido aviso`,
          body: 'No se suspende sola porque no consta ningún correo de fin de prueba. Decide si la suspendes.',
          link,
        },
      })
      .catch(() => undefined);
  }

  /** Solo lectura que ya está pagando por domiciliación o tarjeta: aviso al super admin (uno por semana). */
  private async notifyReadOnlyPaying(tenantId: string, name: string, now: Date): Promise<void> {
    const link = `/admin/tenants/${tenantId}?tab=payments`;
    const already = await this.admin.superAdminNotification.findFirst({
      where: {
        type: 'platform_sepa.read_only_paying',
        link,
        createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) },
      },
      select: { id: true },
    });
    if (already) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_sepa.read_only_paying',
          title: `${name} sigue en solo lectura con el cobro en marcha`,
          body: `Lleva más de ${EXPIRED_READ_ONLY_DAYS} días en solo lectura, pero tiene la orden de domiciliación firmada o un cobro en curso: no se suspende. Presenta o confirma su remesa.`,
          link,
        },
      })
      .catch(() => undefined);
  }

  /**
   * Lo que pagaría con lo que tiene hoy, con el cálculo único de la cuota
   * (`computeSubscriptionCharge`): el precio congelado de su suscripción, su
   * ciclo, el cupón asignado, los trasteros de más y sus extras, con el IVA como
   * se cobra. Con otro plan (`planSlug`), el del catálogo, mensual y sin cupón.
   */
  async monthlyQuote(
    tenantId: string,
    planSlug?: string,
  ): Promise<{ amount: number; label: string; cycle: 'monthly' | 'yearly' }> {
    const row = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: {
        plan: {
          select: {
            slug: true,
            name: true,
            priceMonthly: true,
            priceYearly: true,
            includedUnits: true,
          },
        },
        coupon: {
          select: { id: true, code: true, discountType: true, discountValue: true, planIds: true },
        },
      },
    });
    const own = !planSlug || planSlug === row?.plan.slug;
    const [catalog, units, addons, unitAddon, pricing] = await Promise.all([
      own || !planSlug
        ? null
        : this.admin.subscriptionPlan.findUnique({
            where: { slug: planSlug },
            select: {
              slug: true,
              name: true,
              priceMonthly: true,
              priceYearly: true,
              includedUnits: true,
            },
          }),
      billableUnits(this.admin, tenantId),
      this.admin.tenantSubscriptionAddon.findMany({
        where: { tenantId, suspendedAt: null, cancelledAt: null, addon: { isSystem: false } },
        select: {
          priceMonthly: true,
          quantity: true,
          addon: { select: { name: true, planSlugs: true } },
        },
      }),
      this.admin.subscriptionAddon.findUnique({
        where: { slug: EXTRA_UNITS_ADDON_SLUG },
        select: { priceMonthly: true },
      }),
      platformPricing(this.admin),
    ]);
    const base = own ? row?.plan : catalog;
    if (!base) throw new Error('quote_without_plan');
    // El precio congelado de su suscripción (no el del catálogo de hoy).
    const plan = {
      name: base.name,
      priceMonthly: own
        ? Number(row?.planPriceMonthly ?? base.priceMonthly)
        : Number(base.priceMonthly),
      priceYearly:
        (own ? Number(row?.planPriceYearly ?? base.priceYearly) : Number(base.priceYearly)) || null,
      includedUnits: base.includedUnits,
    };
    const cycle = own ? chargeCycleFor(plan, row?.billingCycle) : 'monthly';
    const extraUnits =
      plan.includedUnits != null
        ? {
            quantity: extraUnitsFor(units, plan.includedUnits),
            unitPrice:
              own && row?.extraUnitPrice != null
                ? Number(row.extraUnitPrice)
                : Number(unitAddon?.priceMonthly ?? 0),
          }
        : null;
    // El cupón asignado (si vale para este plan); un cupón sin fecha de inicio
    // descuenta desde la primera cuota.
    const assigned = own && row ? assignedCouponOf(row) : null;
    const charge = computeSubscriptionCharge({
      plan,
      cycle,
      extraUnits,
      // Los que el plan nuevo no admite se dan de baja al cambiar.
      addons: addons
        .filter((a) => a.addon.planSlugs.length === 0 || a.addon.planSlugs.includes(base.slug))
        .map((a) => ({
          name: a.addon.name,
          unitPrice: Number(a.priceMonthly),
          quantity: a.quantity,
        })),
      coupon: assigned
        ? {
            code: assigned.code,
            discountType: assigned.discountType === 'fixed' ? 'fixed' : 'percentage',
            discountValue: assigned.discountValue,
            monthsLeft: assigned.months ?? null,
          }
        : null,
      pricing,
    });
    const amount = charge.total;
    return {
      amount,
      cycle: charge.cycle,
      label: `${formatEur(amount)} ${charge.cycle === 'yearly' ? 'al año' : 'al mes'}`,
    };
  }

  /**
   * Tenant suspendido: avisos al propietario el día de la suspensión, a los 7 y
   * a los 14 días (el último, que mañana deja de verse su web). Uno por hito y
   * episodio (`suspension_d<días>:<fecha de suspensión>`); si el cron no corrió
   * un día, solo se manda el hito más reciente alcanzado.
   */
  /** Tenants con una promesa de pago que hoy pausa los avisos de impago. */
  private async pausedByPromise(tenantIds: string[], now: Date): Promise<Set<string>> {
    if (tenantIds.length === 0) return new Set();
    const rows = await this.admin.platformPaymentPromise.findMany({
      where: { tenantId: { in: tenantIds }, endedAt: null },
      select: { tenantId: true, until: true },
    });
    return new Set(rows.filter((r) => promisePausesOn(r.until, now)).map((r) => r.tenantId));
  }

  async runSuspensionNotices(now = new Date(), dryRun = false): Promise<number> {
    const tenants = await this.admin.tenant.findMany({
      // Solo a quien se suspendió por impago: a una suspensión a mano por otro
      // motivo no se le dice que es por un pago ni que pagando vuelve.
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'suspended',
        churnReason: 'nonpayment',
      },
      select: { id: true, name: true, canceledAt: true, updatedAt: true },
    });
    let count = 0;
    // Con una promesa de pago vigente no se le escribe por la suspensión.
    const promised = await this.pausedByPromise(
      tenants.map((t) => t.id),
      now,
    );
    for (const t of tenants) {
      if (promised.has(t.id)) continue;
      const since = t.canceledAt ?? t.updatedAt;
      const days = suspensionDays(since, now);
      const milestone = [...SUSPENSION_NOTICE_DAYS].reverse().find((d) => days >= d);
      if (milestone === undefined) continue;
      const type = `suspension_d${milestone}:${since.toISOString().slice(0, 10)}`;
      const sent = await this.admin.tenantLifecycleEmail.findUnique({
        where: { tenantId_type: { tenantId: t.id, type } },
        select: { id: true },
      });
      if (sent) continue;
      try {
        const held = await this.heldAmount(t.id);
        // Con los días que lleva de verdad (si el aviso sale tarde, no dice «14» a quien lleva 25).
        const tmpl = this.suspensionTemplate(t.name, milestone, held, days);
        if (await this.dispatch(t.id, type, tmpl, { withBillingEmail: true, dryRun })) count += 1;
      } catch (err) {
        this.logger.error(
          `tenant-lifecycle: aviso de suspensión de ${t.id}: ${(err as Error).message}`,
        );
      }
    }
    return count;
  }

  /** Lo que sus inquilinos deben y no se les está cobrando (€). */
  private async heldAmount(tenantId: string): Promise<number> {
    const agg = await this.admin.invoice.aggregate({
      where: {
        tenantId,
        kind: RECEIVABLE_KIND,
        deletedAt: null,
        status: { in: ['issued', 'overdue'] },
        total: { gt: 0 },
      },
      _sum: { total: true, amountPaid: true, amountRefunded: true },
    });
    const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
    return (
      Math.max(
        0,
        cents(agg._sum.total) - cents(agg._sum.amountPaid) - cents(agg._sum.amountRefunded),
      ) / 100
    );
  }

  private suspensionTemplate(
    tenantName: string,
    milestone: number,
    held: number,
    daysSince: number,
  ): EmailTemplate {
    const money = held.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
    const day = Math.max(milestone, daysSince);
    const offlineIn = SUSPENSION_WEB_OFFLINE_DAYS - day;
    const name = escapeMarkdownText(tenantName);
    const subject =
      milestone === 0 && daysSince === 0
        ? `Tu cuenta de TrasterOS está suspendida (${tenantName})`
        : offlineIn <= 0
          ? `Tu web ya no se ve: cuenta suspendida (${tenantName})`
          : offlineIn === 1
            ? `Mañana tu web dejará de verse (${tenantName})`
            : `Tu cuenta sigue suspendida: ${money} sin cobrar a tus inquilinos`;
    const lines = [
      `Hola,`,
      ``,
      day === 0
        ? `La cuenta de ${name} en TrasterOS se ha suspendido por un pago pendiente de la suscripción.`
        : `La cuenta de ${name} lleva ${day} días suspendida por un pago pendiente de la suscripción.`,
      ``,
      `Mientras no se regularice:`,
      `- El panel está en solo lectura: puedes consultar, pero no trabajar.`,
      held > 0
        ? `- No se cobra a tus inquilinos: tienes ${money} retenidos.`
        : `- No se cobra a tus inquilinos.`,
      `- Los correos a tus inquilinos (facturas, avisos) están en espera.`,
      `- Tus inquilinos no pueden entrar a su área de clientes ni reservar online.`,
      offlineIn > 1
        ? `- Dentro de ${offlineIn} días tu web pública dejará de verse.`
        : offlineIn === 1
          ? `- Mañana tu web pública dejará de verse.`
          : `- Tu web pública ya no se ve.`,
      ``,
      `Tus inquilinos siguen pudiendo entrar a sus trasteros: el acceso no se corta.`,
      ``,
      `Al pagar, todo vuelve solo: se reactiva el panel, se cobran los recibos retenidos y salen los correos en espera.`,
      ``,
      `[[boton: Pagar y reactivar | ${this.billingUrl}]]`,
      ``,
      `El equipo de TrasterOS`,
    ];
    return { subject, ...renderAdminEmail(lines.join('\n')) };
  }

  /**
   * Prueba gratis de un extra: aviso de que quedan pocos días o de que ha
   * terminado, con el enlace para contratarlo. Uno por prueba y momento
   * (`type` lo deduplica).
   */
  async sendFeatureTrialNotice(
    tenantId: string,
    type: string,
    args: { tenantName: string; addonName: string; expiresAt: Date; ended: boolean },
  ): Promise<boolean> {
    // Solo a cuentas que operan de verdad: no a las exentas, la demo, las
    // suspendidas o dadas de baja; y con su interruptor.
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, billingExempt: true, deletedAt: true, tags: true },
    });
    if (
      !tenant ||
      tenant.deletedAt ||
      tenant.billingExempt ||
      tenant.tags.includes(DEMO_TENANT_TAG) ||
      !['trial', 'active'].includes(tenant.status)
    ) {
      return false;
    }
    if (!(await this.switchOn('sendExtraTrial'))) return false;
    const date = args.expiresAt.toLocaleDateString('es-ES', {
      day: 'numeric',
      month: 'long',
      timeZone: 'Europe/Madrid',
    });
    const subject = args.ended
      ? `Tu prueba de ${args.addonName} ha terminado`
      : `Tu prueba de ${args.addonName} termina el ${date}`;
    const addon = escapeMarkdownText(args.addonName);
    const name = escapeMarkdownText(args.tenantName);
    const body = [
      'Hola,',
      '',
      args.ended
        ? `La prueba gratis de ${addon} en ${name} ha terminado y la función se ha desactivado. Tus datos siguen ahí.`
        : `La prueba gratis de ${addon} en ${name} termina el ${date}.`,
      '',
      args.ended
        ? 'Si quieres seguir usándola, contrátala desde Configuración → Suscripción y se activa al momento.'
        : 'Para no perderla, contrátala antes desde Configuración → Suscripción; se mantiene sin cortes.',
      '',
      `[[boton: Contratar | ${this.billingUrl}]]`,
      '',
      'El equipo de TrasterOS',
    ].join('\n');
    return this.dispatch(tenantId, type, { subject, ...renderAdminEmail(body) });
  }

  /**
   * Propuesta de un extra: qué es, precio, prueba gratis si se ha activado y
   * enlace para contratarlo. Devuelve a cuántos propietarios se envía.
   */
  async sendAddonOffer(
    tenantId: string,
    args: {
      tenantName: string;
      addonName: string;
      description: string | null;
      priceMonthly: number;
      pricesIncludeVat: boolean;
      message: string | null;
      trialUntil: Date | null;
      /** Aclaración del precio (la domiciliación SEPA va por tramos de clientes domiciliados). */
      priceNote?: string | null;
    },
  ): Promise<number> {
    const recipients = await this.commercialRecipients(tenantId);
    if (recipients.length === 0) return 0;
    const price = `${args.priceMonthly.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}/mes${
      args.pricesIncludeVat ? ' (IVA incluido)' : ' + IVA'
    }`;
    const until = args.trialUntil?.toLocaleDateString('es-ES', {
      day: 'numeric',
      month: 'long',
      timeZone: 'Europe/Madrid',
    });
    const body = [
      'Hola,',
      '',
      ...(args.message ? [args.message, ''] : []),
      `Te proponemos ${args.addonName} para ${escapeMarkdownText(args.tenantName)}.`,
      ...(args.description ? ['', args.description] : []),
      '',
      `Precio: ${price}. Se activa al momento y lo puedes cancelar cuando quieras.`,
      ...(args.priceNote ? ['', args.priceNote] : []),
      ...(until
        ? ['', `Te lo hemos activado gratis hasta el ${until} para que lo pruebes sin compromiso.`]
        : []),
      '',
      `[[boton: Contratar | ${this.billingUrl}]]`,
      '',
      'Si tienes dudas, responde a este correo.',
      '',
      'El equipo de TrasterOS',
    ].join('\n');
    // Es una oferta: cada propietario recibe la suya con su enlace de baja.
    const type = `addon_offer:${Date.now()}`;
    const subject = until
      ? `Prueba gratis de ${args.addonName} hasta el ${until}`
      : `${args.addonName} para ${args.tenantName}`;
    const sender = await this.repSender(tenantId, type);
    try {
      await this.admin.tenantLifecycleEmail.create({ data: { tenantId, type } });
    } catch {
      return 0;
    }
    await this.emailQueue.addBulk(
      recipients.map((r) => {
        const unsub = platformUnsubscribeFooter({
          key: this.unsubscribeKey,
          webBaseUrl: this.webBaseUrl,
          apiBaseUrl: this.apiBaseUrl,
          userId: r.userId,
        });
        const mail = renderAdminEmail(body, {
          footerHtml: `${unsub.footerHtml}<br>`,
          footerText: unsub.footerText,
        });
        return {
          name: JOB_EMAIL_SEND,
          data: {
            to: r.email,
            kind: lifecycleKind(type),
            aboutTenantId: tenantId,
            subject,
            html: mail.html,
            text: mail.text,
            headers: unsub.headers,
            ...(sender ? { fromName: sender.fromName, replyTo: sender.replyTo } : {}),
          },
        };
      }),
    );
    return recipients.length;
  }

  /** A cuántos les llegaría una oferta (propietarios verificados sin la baja). */
  async addonOfferRecipients(tenantId: string): Promise<number> {
    return (await this.commercialRecipients(tenantId)).length;
  }

  /**
   * Destinatarios de una comunicación comercial: propietarios verificados y
   * activos que no se han dado de baja de las novedades y ofertas (nunca el
   * email de facturación, que no tiene enlace de baja).
   */
  private async commercialRecipients(
    tenantId: string,
  ): Promise<{ userId: string; email: string }[]> {
    const owners = await this.admin.user.findMany({
      where: {
        tenantId,
        role: 'owner',
        isActive: true,
        emailVerifiedAt: { not: null },
      },
      select: { id: true, email: true },
      orderBy: { createdAt: 'asc' },
    });
    // La baja de las novedades y ofertas va por dirección.
    const optOuts = await platformNewsOptOutsFor(
      this.admin,
      owners.map((o) => o.email),
    );
    const seen = new Set<string>();
    return owners.flatMap((o) => {
      const email = o.email.trim().toLowerCase();
      if (seen.has(email) || optOuts.has(email)) return [];
      seen.add(email);
      return [{ userId: o.id, email }];
    });
  }

  /** A cuántas direcciones iría una propuesta de cuota (0 = no se puede enviar). */
  async quoteRecipientCount(tenantId: string): Promise<number> {
    return (await this.recipientsFor(tenantId)).length;
  }

  /**
   * Propuesta de cuota (plan + extras) con su desglose, cuánto dura el
   * descuento, hasta cuándo vale y el botón para aceptarla.
   */
  async sendQuoteOffer(
    tenantId: string,
    args: {
      tenantName: string;
      quote: AdminQuoteDto;
      message: string | null;
      /** Enlace a Suscripción con el plan, el ciclo y el cupón ya elegidos. */
      acceptUrl?: string | null;
      /** Hasta cuándo vale la propuesta. */
      expiresAt?: Date | null;
      /** La envía un comercial: sale a su nombre y las respuestas le llegan a él. */
      sender?: EmailSenderOverride;
    },
  ): Promise<number> {
    const recipients = await this.recipientsFor(tenantId);
    if (recipients.length === 0) return 0;
    const q = args.quote;
    const money = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
    const period = q.cycle === 'yearly' ? 'al año' : 'al mes';
    const body = [
      'Hola,',
      '',
      ...(args.message ? [args.message, ''] : []),
      `Esta es la propuesta para ${escapeMarkdownText(args.tenantName)}:`,
      '',
      ...quoteOfferEmailLines(q, { expiresAt: args.expiresAt ?? null }),
      '',
      'Para aceptarla, entra en Suscripción y pulsa «Aceptar la propuesta»: se te aplican el plan, los extras y el descuento, y se cobra por donde pagas tu cuota (si aún no pagas, allí mismo eliges cómo).',
      '',
      `[[boton: Ver y aceptar la propuesta | ${args.acceptUrl ?? this.billingUrl}]]`,
      '',
      'Si tienes dudas, responde a este correo.',
      '',
      args.sender?.signature ?? 'El equipo de TrasterOS',
    ].join('\n');
    const sent = await this.dispatch(
      tenantId,
      `quote_offer:${Date.now()}`,
      {
        subject: `Tu propuesta de TrasterOS: ${money(q.total)} ${period}`,
        ...renderAdminEmail(body),
      },
      args.sender ? { sender: args.sender } : {},
    );
    return sent ? recipients.length : 0;
  }

  /**
   * Aviso al tenant sobre una propuesta abierta (mejora 3): que va a caducar o
   * que ya no se puede aceptar. Una vez por propuesta y tipo (`key`). Sale a
   * nombre del comercial si la envió él. Devuelve si se ha enviado.
   */
  async sendQuoteOfferNotice(
    tenantId: string,
    key: string,
    mail: { subject: string; body: string },
    sender?: EmailSenderOverride,
  ): Promise<boolean> {
    return this.dispatch(
      tenantId,
      `quote_offer_notice:${key}`,
      { subject: mail.subject, ...renderAdminEmail(mail.body) },
      sender ? { sender } : {},
    );
  }

  /**
   * Ayuda para arrancar según el uso de la prueba: al día 3 sin locales, al 7
   * sin inquilinos y al 12 sin facturas, un correo con los pasos y la oferta
   * de ayuda. El del día 12 deja además un seguimiento al super admin para
   * llamarle. Uno por tipo y tenant.
   */
  async runActivationNudges(now = new Date(), dryRun = false): Promise<number> {
    const day = 86_400_000;
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'trial',
        createdAt: { lte: new Date(now.getTime() - 3 * day) },
        users: { some: { role: 'owner', emailVerifiedAt: { not: null } } },
      },
      select: {
        id: true,
        name: true,
        createdAt: true,
        trialEndsAt: true,
        tenantLifecycleEmails: { select: { type: true } },
        // Los días cuentan desde que activó la cuenta, no desde el registro.
        users: {
          where: { role: 'owner', emailVerifiedAt: { not: null } },
          orderBy: { emailVerifiedAt: 'asc' },
          take: 1,
          select: { emailVerifiedAt: true },
        },
        _count: {
          select: {
            facilities: { where: { deletedAt: null } },
            customers: { where: { deletedAt: null } },
            invoices: {
              where: {
                deletedAt: null,
                kind: 'invoice',
                status: { in: ['issued', 'paid', 'overdue'] },
              },
            },
          },
        },
      },
    });
    const steps = [
      { type: 'activation_facility', after: 3, missing: (c: Counts) => c.facilities === 0 },
      {
        type: 'activation_customer',
        after: 7,
        // El texto da por hecho que ya tiene el local.
        missing: (c: Counts) => c.facilities > 0 && c.customers === 0,
      },
      { type: 'activation_invoice', after: 12, missing: (c: Counts) => c.invoices === 0 },
    ] as const;
    let count = 0;
    for (const t of tenants) {
      try {
        const anchor = t.users[0]?.emailVerifiedAt ?? t.createdAt;
        const days = Math.floor(
          (now.getTime() - Math.max(anchor.getTime(), t.createdAt.getTime())) / day,
        );
        // Con la prueba a punto de acabar ya le llega el aviso de fin de prueba,
        // y pasadas dos semanas la ayuda llega tarde.
        if (days > ACTIVATION_MAX_DAYS) continue;
        if (t.trialEndsAt && t.trialEndsAt.getTime() - now.getTime() < 3 * day) continue;
        const sent = new Set(t.tenantLifecycleEmails.map((e) => e.type));
        // Solo el paso más avanzado que toca (si va con retraso no le llegan tres seguidos).
        const step = [...steps].reverse().find((s) => days >= s.after && s.missing(t._count));
        if (!step || sent.has(step.type)) continue;
        const tmpl = this.activationTemplate(t.name, step.type, days);
        if (await this.dispatch(t.id, step.type, tmpl, { dryRun })) {
          count += 1;
          if (!dryRun && step.type === 'activation_invoice') {
            await this.admin.tenantFollowup.create({
              data: {
                tenantId: t.id,
                superAdminId: null,
                title: `Llamar: lleva ${days} días de prueba sin facturar`,
                // Hoy en hora de España (no el día UTC).
                dueDate: todayInTimezone('Europe/Madrid', now),
              },
            });
          }
        }
      } catch (err) {
        this.logger.error(
          `tenant-lifecycle: ayuda para arrancar de ${t.id}: ${(err as Error).message}`,
        );
      }
    }
    return count;
  }

  private activationTemplate(tenantName: string, type: string, days: number): EmailTemplate {
    const base = this.billingUrl.replace('/settings/saas-billing', '');
    const name = escapeMarkdownText(tenantName);
    const content: Record<string, { subject: string; lines: string[]; cta: [string, string] }> = {
      activation_facility: {
        subject: 'Da de alta tu primer local en TrasterOS',
        lines: [
          `Aún no has creado ningún local en ${name}. Es el primer paso y se hace en un par de minutos:`,
          '',
          '1. Crea el local (nombre, dirección y horario).',
          '2. Añade los tipos de trastero con sus precios.',
          '3. Da de alta los trasteros (o impórtalos desde un Excel).',
        ],
        cta: ['Crear mi primer local', `${base}/facilities`],
      },
      activation_customer: {
        subject: 'Trae a tus inquilinos a TrasterOS',
        lines: [
          `Ya tienes ${name} montado; ahora faltan tus inquilinos.`,
          '',
          'Puedes darlos de alta uno a uno o importarlos todos de golpe desde un Excel o CSV (inquilinos, trasteros y contratos), sin volver a escribirlos.',
        ],
        cta: ['Importar mis inquilinos', `${base}/customers/import`],
      },
      activation_invoice: {
        subject: '¿Te ayudamos a emitir tu primera factura?',
        lines: [
          `Llevas ${days} días de prueba en ${name} y todavía no has emitido ninguna factura.`,
          '',
          'Si quieres, te ayudamos a dejarlo listo en una llamada: series de facturación, cobro automático y la facturación mensual de tus contratos. Pídelo desde Soporte en tu panel y te escribimos.',
        ],
        cta: ['Ir a mis facturas', `${base}/invoices`],
      },
    };
    const c = content[type]!;
    const body = [
      'Hola,',
      '',
      ...c.lines,
      '',
      `[[boton: ${c.cta[0]} | ${c.cta[1]}]]`,
      '',
      'Un saludo,',
      'El equipo de TrasterOS',
    ].join('\n');
    return { subject: c.subject, ...renderAdminEmail(body) };
  }

  /** La bienvenida sale al activar la cuenta; el cron recoge lo que quedara pendiente. */
  @OnEvent(TENANT_OWNER_VERIFIED, { async: true, promisify: true })
  async onOwnerVerified({ tenantId }: { tenantId: string }): Promise<void> {
    try {
      if (!(await this.switchOn('sendWelcome'))) return;
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true, slug: true, billingExempt: true, status: true, deletedAt: true },
      });
      // Ni a las exentas ni a una cuenta suspendida o dada de baja.
      if (
        !tenant ||
        tenant.billingExempt ||
        tenant.deletedAt ||
        !['trial', 'active'].includes(tenant.status)
      ) {
        return;
      }
      await this.dispatch(
        tenantId,
        'welcome',
        await this.welcomeTemplate(tenant.name, tenant.slug),
      );
    } catch (err) {
      this.logger.error(`bienvenida de ${tenantId}: ${(err as Error).message}`);
    }
  }

  private async runWelcome(dryRun = false): Promise<number> {
    const since = new Date(Date.now() - 7 * DAY_MS);
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: { in: ['trial', 'active'] },
        createdAt: { gte: since },
        users: { some: { role: 'owner', emailVerifiedAt: { not: null } } },
        tenantLifecycleEmails: { none: { type: 'welcome' } },
      },
      select: { id: true, name: true, slug: true },
    });
    let count = 0;
    for (const t of tenants) {
      try {
        const tmpl = await this.welcomeTemplate(t.name, t.slug);
        if (await this.dispatch(t.id, 'welcome', tmpl, { dryRun })) count += 1;
      } catch (err) {
        this.logger.error(`tenant-lifecycle: bienvenida de ${t.id}: ${(err as Error).message}`);
      }
    }
    return count;
  }

  /**
   * Cuentas sin activar: recordatorio con enlace nuevo a las 24 h y a las 72 h.
   * Salen siempre (sin ellos la cuenta no llega a usarse); uno por tipo y tenant.
   */
  async runVerificationReminders(now = new Date()): Promise<number> {
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'trial',
        createdAt: { lte: new Date(now.getTime() - DAY_MS) },
        users: { none: { emailVerifiedAt: { not: null } } },
      },
      select: {
        id: true,
        createdAt: true,
        tenantLifecycleEmails: { select: { type: true } },
        users: { where: { role: 'owner', isActive: true }, select: { id: true }, take: 1 },
      },
    });
    let count = 0;
    for (const t of tenants) {
      const owner = t.users[0];
      if (!owner) continue;
      const sent = new Set(t.tenantLifecycleEmails.map((e) => e.type));
      const hours = (now.getTime() - t.createdAt.getTime()) / (60 * 60 * 1000);
      const type = hours >= 72 ? 'verify_reminder_2' : 'verify_reminder_1';
      if (sent.has(type)) continue;
      try {
        await this.admin.tenantLifecycleEmail.create({ data: { tenantId: t.id, type } });
      } catch {
        continue; // Otra réplica lo reservó.
      }
      try {
        await this.auth.sendVerificationReminder(t.id, owner.id, type === 'verify_reminder_2');
        count += 1;
      } catch (err) {
        // No salió: se retira la reserva y se reintenta a la hora siguiente.
        await this.admin.tenantLifecycleEmail
          .deleteMany({ where: { tenantId: t.id, type } })
          .catch(() => undefined);
        this.logger.error(`recordatorio de activación de ${t.id}: ${(err as Error).message}`);
      }
    }
    return count;
  }

  /**
   * Borra las cuentas que nunca se activaron: libera el identificador y no
   * guarda datos de quien no llegó a usar el servicio. Solo a partir de los 30
   * días y con el último aviso enviado hace al menos 7; sin activar no se puede
   * entrar, así que no hay nada más que conservar. Si aun así tuviera datos, se
   * deja y se avisa en el registro.
   */
  async purgeUnverifiedAccounts(now = new Date()): Promise<number> {
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        // En prueba, o ya pasada a solo lectura sin pagar (si el cron de las 08:00
        // venció la prueba antes que este repaso, igualmente se borra).
        OR: [
          { status: 'trial' },
          { status: 'active', subscription: { is: { status: 'expired' } } },
        ],
        createdAt: { lte: new Date(now.getTime() - UNVERIFIED_PURGE_DAYS * DAY_MS) },
        users: { none: { emailVerifiedAt: { not: null } } },
        facilities: { none: {} },
        customers: { none: {} },
        tenantLifecycleEmails: {
          some: {
            type: 'verify_reminder_2',
            sentAt: { lte: new Date(now.getTime() - 7 * DAY_MS) },
          },
        },
      },
      select: { id: true, slug: true },
    });
    let count = 0;
    for (const { id: tenantId, slug } of tenants) {
      try {
        const where = { tenantId };
        await this.admin.$transaction([
          this.admin.auditLog.deleteMany({ where }),
          this.admin.emailVerificationToken.deleteMany({ where }),
          this.admin.passwordResetToken.deleteMany({ where }),
          this.admin.session.deleteMany({ where }),
          this.admin.messageTemplate.deleteMany({ where }),
          this.admin.invoiceSeries.deleteMany({ where }),
          this.admin.tenantSubscription.deleteMany({ where }),
          this.admin.user.deleteMany({ where }),
          this.admin.tenant.delete({ where: { id: tenantId } }),
        ]);
        this.logger.log(`cuenta sin activar borrada: ${slug}`);
        count += 1;
      } catch (err) {
        this.logger.error(`no se pudo borrar la cuenta ${slug}: ${(err as Error).message}`);
      }
    }
    return count;
  }

  /**
   * Recordatorios de la prueba en cada hito (7, 3 y 1 días): uno por prueba (la
   * clave lleva el día en que acaba, así una prueba ampliada o reabierta vuelve
   * a avisar) y por el hito más reciente ya alcanzado, de modo que un día sin
   * cron no pierde el aviso. Los días son naturales (hora de España). No se
   * escribe a quien ya eligió cómo pagar (domiciliación o tarjeta guardada), ni
   * a quien ya paga, ni a una cuenta con la baja programada.
   */
  private async runTrialReminders(now = new Date(), dryRun = false): Promise<number> {
    const tenants = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        billingExempt: false,
        status: 'trial',
        cancelScheduledAt: null,
        trialEndsAt: { gt: now, lte: new Date(now.getTime() + 8 * DAY_MS) },
        subscription: {
          is: {
            billingMode: { notIn: ['sepa', 'redsys'] },
            status: { notIn: ['active', 'past_due'] },
          },
        },
      },
      select: {
        id: true,
        name: true,
        trialEndsAt: true,
        subscription: { select: { plan: { select: { name: true } } } },
        tenantLifecycleEmails: { select: { type: true, sentAt: true } },
      },
    });
    let count = 0;
    for (const t of tenants) {
      try {
        if (!t.trialEndsAt) continue;
        const daysLeft = naturalDaysBetween(now, t.trialEndsAt);
        // El hito más reciente alcanzado: con 2 días por delante, el de 3.
        const milestone = [...TRIAL_MILESTONES].reverse().find((m) => daysLeft <= m.days);
        if (!milestone) continue;
        const endDay = madridDay(t.trialEndsAt);
        const type = `${milestone.type}:${endDay}`;
        // Los avisos antiguos eran «uno por tipo de por vida»: si ya salió el de
        // esta prueba, no se repite al desplegar.
        const floor = t.trialEndsAt.getTime() - (milestone.days + 1) * DAY_MS;
        const already = t.tenantLifecycleEmails.some(
          (e) => e.type === type || (e.type === milestone.type && e.sentAt.getTime() >= floor),
        );
        if (already) continue;
        const limits = await this.trialPendingNote(t.id).catch(() => []);
        const quote = await this.monthlyQuote(t.id).catch(() => null);
        const tmpl = await this.templates.render('trial_ending', {
          empresa: t.name,
          dias: remainingText(daysLeft),
          fecha: formatDateLong(t.trialEndsAt),
          plan: t.subscription?.plan.name ?? '',
          importe: quote?.label ?? QUOTE_FALLBACK,
          enlace_pago: this.billingUrl,
          limites: limits.join('\n'),
        });
        if (await this.dispatch(t.id, type, tmpl, { dryRun })) count += 1;
      } catch (err) {
        this.logger.error(
          `tenant-lifecycle: aviso de prueba de ${t.id}: ${(err as Error).message}`,
        );
      }
    }
    return count;
  }

  /**
   * Encola el email a los destinatarios del tenant y registra la fila de
   * idempotencia. Decisión: si NO hay destinatarios (owner verificado o
   * billingEmail), NO registramos la fila → se reintentará cuando el tenant
   * tenga un owner verificado (no perdemos el email de bienvenida por un alta
   * sin verificar aún). Devuelve true si se encoló.
   */
  private async dispatch(
    tenantId: string,
    type: string,
    tmpl: EmailTemplate,
    opts: { sender?: EmailSenderOverride; withBillingEmail?: boolean; dryRun?: boolean } = {},
  ): Promise<boolean> {
    const recipients = await this.recipientsFor(tenantId, opts.withBillingEmail);
    if (recipients.length === 0) return false;
    // Los correos de la prueba de un cliente de un comercial salen a su nombre.
    const sender = opts.sender ?? (await this.repSender(tenantId, type));

    // Vista previa («saldrían N correos»): solo mira si ya salió.
    if (opts.dryRun) {
      const sent = await this.admin.tenantLifecycleEmail.findUnique({
        where: { tenantId_type: { tenantId, type } },
        select: { id: true },
      });
      return !sent;
    }

    // Registramos la fila ANTES de encolar: si otra réplica ya la creó, el
    // UNIQUE (tenant, type) lanza P2002 y no duplicamos el envío.
    let reservedId: string;
    try {
      reservedId = (await this.admin.tenantLifecycleEmail.create({ data: { tenantId, type } })).id;
    } catch {
      // Ya enviado por otra réplica/ejecución concurrente → no reencolar.
      return false;
    }

    try {
      await this.emailQueue.addBulk(
        recipients.map((to) => ({
          name: JOB_EMAIL_SEND,
          data: {
            to,
            kind: lifecycleKind(type),
            aboutTenantId: tenantId,
            subject: tmpl.subject,
            html: tmpl.html,
            text: tmpl.text,
            ...(sender ? { fromName: sender.fromName, replyTo: sender.replyTo } : {}),
          },
        })),
      );
    } catch (err) {
      // No se encoló (cola caída): se retira la reserva para que el próximo repaso lo reintente.
      await this.admin.tenantLifecycleEmail
        .deleteMany({ where: { id: reservedId } })
        .catch(() => undefined);
      throw err;
    }
    return true;
  }

  /**
   * Remitente del comercial de la cuenta para los correos de la prueba y de
   * puesta en marcha (no para cobros ni impagos), si la dirección lo quiere.
   */
  private async repSender(tenantId: string, type: string): Promise<EmailSenderOverride | null> {
    if (!/^(welcome|trial_|trial-|nudge|activation|addon_offer|quote_offer)/.test(type))
      return null;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        salesRep: { select: { fullName: true, email: true, role: true, isActive: true } },
      },
    });
    const rep = tenant?.salesRep;
    if (!rep?.isActive || rep.role !== 'sales') return null;
    const settings = await this.admin.platformSalesSettings.findFirst({
      select: { lifecycleFromRep: true },
    });
    if (settings && !settings.lifecycleFromRep) return null;
    return {
      fromName: `${rep.fullName} · TrasterOS`,
      replyTo: { email: rep.email, name: rep.fullName },
    };
  }

  /**
   * Emails de destino de un tenant: owners verificados activos o billingEmail.
   * Lo que invita a usar el panel (`verifiedOnly`) solo va a quien puede entrar.
   */
  private async recipientsFor(tenantId: string, withBillingEmail = false): Promise<string[]> {
    const owners = await this.admin.user.findMany({
      where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
      select: { email: true },
    });
    // Una cuenta sin activar solo recibe los correos de «activa tu cuenta» (salen
    // por otro camino): sin propietario verificado no se escribe a nadie, ni al
    // email de facturación, que es la dirección que se tecleó al registrarse.
    if (owners.length === 0) return [];
    const emails = new Set(owners.map((o) => o.email.toLowerCase()));
    // Los avisos de pago van también al email de facturación (los mismos
    // destinatarios que los recordatorios de impago).
    if (withBillingEmail) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { billingEmail: true },
      });
      if (tenant?.billingEmail) emails.add(tenant.billingEmail.toLowerCase());
    }
    return [...emails];
  }

  // --- Plantillas (español, tono cordial de operador SaaS) ---

  /** Lo que aún le falta para sacarle partido, según lo que tiene de verdad. */
  private async trialPendingNote(tenantId: string): Promise<string[]> {
    const [ready, units, contracts] = await Promise.all([
      tenantReadiness(this.admin, tenantId),
      this.admin.unit.count({ where: { tenantId } }),
      this.admin.contract.count({ where: { tenantId, deletedAt: null, signedAt: { not: null } } }),
    ]);
    const pending = [
      ...(ready.hasFacility ? [] : ['crear tu primer local']),
      ...(units > 0 ? [] : ['dar de alta tus trasteros']),
      ...(ready.hasCompany ? [] : ['completar los datos de tu empresa']),
      ...(ready.hasPayment ? [] : ['elegir cómo te pagan tus inquilinos']),
      ...(contracts > 0 ? [] : ['firmar tu primer contrato']),
    ];
    if (pending.length === 0) return [];
    return [`Antes de que termine te falta: ${pending.join(', ')}.`];
  }

  /**
   * Los valores de las variables de los correos automáticos con los datos reales
   * de un tenant (vista previa y prueba de «Correos automáticos»). Null si no existe.
   */
  async sampleVarsForTenant(
    tenantId: string,
  ): Promise<{ name: string; vars: Record<string, string> } | null> {
    const t = await this.admin.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: {
        id: true,
        name: true,
        slug: true,
        trialEndsAt: true,
        subscription: { select: { plan: { select: { name: true } } } },
      },
    });
    if (!t) return null;
    const now = new Date();
    const base = this.billingUrl.replace('/settings/saas-billing', '');
    const [quote, limits, units, web] = await Promise.all([
      this.monthlyQuote(t.id).catch(() => null),
      this.trialPendingNote(t.id).catch(() => []),
      this.admin.unit.count({ where: { tenantId: t.id } }),
      withWildcardSubdomains(this.admin, {
        slug: t.slug,
        customDomain: null,
        customDomainVerifiedAt: null,
        subdomainReadyAt: null,
      }).then((x) => tenantPublicUrl(base, x, { kind: 'home' })),
    ]);
    const ends = t.trialEndsAt ?? new Date(now.getTime() + 7 * DAY_MS);
    return {
      name: t.name,
      vars: {
        empresa: t.name,
        identificador: t.slug,
        enlace_panel: `${base}/dashboard`,
        enlace_web: web,
        enlace_pago: this.billingUrl,
        dias: remainingText(Math.max(0, naturalDaysBetween(now, ends))),
        fecha: formatDateLong(ends),
        plan: t.subscription?.plan.name ?? '',
        importe: quote?.label ?? QUOTE_FALLBACK,
        trasteros: String(units),
        limites: limits.join('\n'),
      },
    };
  }

  // Textos editables desde el panel admin (Comunicación → Correos automáticos).

  private async welcomeTemplate(tenantName: string, slug: string): Promise<EmailTemplate> {
    const base = this.billingUrl.replace('/settings/saas-billing', '');
    // Recién dada de alta no tiene dominio propio: su web es el subdominio (si
    // el comodín está activo) o `/s/<slug>` (`tenantWebAddress`).
    const web = tenantPublicUrl(
      base,
      await withWildcardSubdomains(this.admin, {
        slug,
        customDomain: null,
        customDomainVerifiedAt: null,
        subdomainReadyAt: null,
      }),
      { kind: 'home' },
    );
    return this.templates.render('welcome', {
      empresa: tenantName,
      identificador: slug,
      enlace_panel: `${base}/dashboard`,
      enlace_web: web,
    });
  }
}

/** Correo de la plataforma de cada aviso del ciclo de vida (remitente y `{tipo}`). */
export function lifecycleKind(
  type: string,
): 'welcome' | 'activation' | 'trial_ending' | 'payment_pending' | 'proposal' | 'plan_notice' {
  if (type.startsWith('addon_offer') || type.startsWith('quote_offer')) return 'proposal';
  if (type.startsWith('activation_')) return 'activation';
  if (type === 'welcome') return 'welcome';
  if (type === 'past_due' || type.startsWith('past_due:')) return 'payment_pending';
  if (type.startsWith('suspension_')) return 'payment_pending';
  if (type.startsWith('feature_trial') || type.startsWith('free_plan')) return 'plan_notice';
  return 'trial_ending';
}
