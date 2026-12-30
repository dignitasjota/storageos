import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@storageos/database';
import {
  DUNNING_TEMPLATE_KINDS,
  DUNNING_TEMPLATE_LABELS,
  dunningTemplateUnknownVariables,
  type DunningTemplateKind,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import { formatDateLong, formatEurGrouped as formatEur } from '../../common/format';
import { isUniqueViolation } from '../../common/prisma-errors';
import { assertRecoveryWriteAllowed } from '../../common/recovery/recovery-charge-guard';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { AuditService } from '../auth/audit.service';
import { formatIban } from '../customer-emails/customer-emails.templates';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { addonBillingMessage, type AddonBillingMessageKind } from './addon-billing-message';
import {
  dunningMessage,
  sepaBounceMessage,
  type DunningMessageKind,
  type DunningPaymentOptions,
} from './platform-dunning-message';
import {
  DUNNING_MARK_ALERT,
  DUNNING_MARK_MANUAL,
  MANUAL_REMINDER_COOLDOWN_MS,
  decideDunning,
  dunningPlanFor,
  isBeingCollected,
  isClaimable,
  isGoingAway,
  loadDunningState,
  type DunningDecision,
  type DunningPlan,
  type DunningStep,
} from './platform-dunning-schedule';
import {
  PlatformPaymentPromisesService,
  promisePausesOn,
} from './platform-payment-promises.service';
import {
  ADDON_CONTRACTED_EVENT,
  SaasAddonsService,
  type AddonContractedEvent,
} from './saas-addons.service';
import {
  DUE_SUBSCRIPTION_INCLUDE,
  computeDues,
  type DueContext,
  type DueSubscriptionRow,
} from './subscription-due.loader';

import type { SubscriptionDue } from './platform-due';
import type { Env } from '../../config/env.schema';
import type {
  DunningTemplateInput,
  DunningTemplatePreviewDto,
  DunningTemplatePreviewInput,
  DunningTemplatesDto,
  DunningPreviewDto,
  DunningPreviewTenantDto,
  AddonPaymentOptionsDto,
  DunningRunResultDto,
  PlatformDunningSettingsDto,
  UpdatePlatformDunningSettingsInput,
} from '@storageos/shared';

const MODE_LABEL: Record<string, string> = {
  stripe: 'Stripe',
  sepa: 'domiciliación SEPA',
  redsys: 'cobro con tarjeta',
  manual: 'pago a mano',
};
const DAY_MS = 24 * 60 * 60 * 1000;
const MADRID_ISO_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
/** IBAN del acreedor SEPA de la plataforma (el de las transferencias). */
const CREDITOR_AAD = 'platform-sepa-settings';
/** Cuotas domiciliadas esperando remesa: se avisa al super admin a partir de estos días. */
const SEPA_AWAITING_ALERT_DAYS = 3;

interface DunningSettings {
  enabled: boolean;
  reminder1Days: number;
  reminder2Days: number;
  suspendDays: number;
  enabledAt: Date | null;
}

/** Textos propios guardados: `{ reminder_1: { subject, body, updatedAt }, … }`. */
type StoredTemplates = Partial<
  Record<DunningTemplateKind, { subject: string; body: string; updatedAt?: string }>
>;

function storedTemplates(raw: unknown): StoredTemplates {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: StoredTemplates = {};
  for (const kind of DUNNING_TEMPLATE_KINDS) {
    const t = (raw as Record<string, unknown>)[kind] as
      | { subject?: unknown; body?: unknown; updatedAt?: unknown }
      | undefined;
    if (t && typeof t.subject === 'string' && typeof t.body === 'string') {
      out[kind] = {
        subject: t.subject,
        body: t.body,
        ...(typeof t.updatedAt === 'string' ? { updatedAt: t.updatedAt } : {}),
      };
    }
  }
  return out;
}

/** Qué texto propio usa cada correo (el recordatorio a una cuenta suspendida, ninguno). */
const TEMPLATE_OF: Partial<Record<DunningMessageKind, DunningTemplateKind>> = {
  reminder_1: 'reminder_1',
  reminder_2: 'reminder_2',
  suspended: 'suspended',
  manual: 'manual',
};

interface SendOutcome {
  /** Direcciones a las que ha llegado. */
  delivered: number;
  recipients: number;
  /** Direcciones a las que se intentó. */
  to?: string[];
  /** Por qué no ha llegado (si no ha llegado a todas). */
  problem: string | null;
}

type StepOutcome = 'skipped' | 'reminded' | 'undelivered' | 'suspended';

/**
 * Recordatorios de impago de la suscripción (lo que cobra TrasterOS a sus
 * tenants). La deuda la decide la definición única (`computeSubscriptionDue`):
 * solo se reclama lo que es impago de verdad (no lo que está en el banco, ni
 * lo que espera remesa con el mandato firmado, ni un cobro de tarjeta con
 * reintentos), y nunca a quien está de baja, anonimizado, exento o en prueba.
 * El calendario de los pasos lo decide `planDunning` (un paso por día).
 */
@Injectable()
export class PlatformDunningService {
  private readonly logger = new Logger(PlatformDunningService.name);
  private readonly webBaseUrl: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    config: ConfigService<Env, true>,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly addons: SaasAddonsService,
    private readonly promises: PlatformPaymentPromisesService,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  // ------------------------------------------------------------- ajustes

  private async loadSettings(): Promise<DunningSettings> {
    let row = await this.admin.platformDunningSettings.findFirst();
    if (!row) {
      // Un único registro (índice único): si otra lectura lo crea a la vez, se usa ese.
      row = await this.admin.platformDunningSettings.create({ data: {} }).catch(async (err) => {
        if (!isUniqueViolation(err)) throw err;
        return this.admin.platformDunningSettings.findFirstOrThrow();
      });
    }
    return {
      enabled: row.enabled,
      reminder1Days: row.reminder1Days,
      reminder2Days: row.reminder2Days,
      suspendDays: row.suspendDays,
      enabledAt: row.enabledAt,
    };
  }

  private toDto(s: DunningSettings): PlatformDunningSettingsDto {
    return {
      enabled: s.enabled,
      reminder1Days: s.reminder1Days,
      reminder2Days: s.reminder2Days,
      suspendDays: s.suspendDays,
      enabledAt: s.enabledAt?.toISOString() ?? null,
    };
  }

  async getSettings(): Promise<PlatformDunningSettingsDto> {
    return this.toDto(await this.loadSettings());
  }

  /**
   * Guarda lo que llega (lo que no llega se queda como estaba). Los días van
   * estrictamente en orden. Al activarlo, los impagos que ya existían cuentan
   * desde hoy: empiezan por el primer recordatorio.
   */
  async updateSettings(
    input: UpdatePlatformDunningSettingsInput,
  ): Promise<PlatformDunningSettingsDto> {
    const current = await this.loadSettings();
    const next = {
      enabled: input.enabled ?? current.enabled,
      reminder1Days: input.reminder1Days ?? current.reminder1Days,
      reminder2Days: input.reminder2Days ?? current.reminder2Days,
      suspendDays: input.suspendDays ?? current.suspendDays,
    };
    if (next.reminder1Days >= next.reminder2Days) {
      throw new BadRequestException({
        code: 'invalid_dunning_order',
        message: 'El segundo recordatorio tiene que ir al menos un día después del primero.',
      });
    }
    if (next.reminder2Days >= next.suspendDays) {
      throw new BadRequestException({
        code: 'invalid_dunning_order',
        message: 'La suspensión tiene que ir al menos un día después del segundo recordatorio.',
      });
    }
    const enabledAt =
      next.enabled && !current.enabled ? new Date() : next.enabled ? current.enabledAt : null;
    // `loadSettings` ya ha dejado el registro creado.
    await this.admin.platformDunningSettings.updateMany({ data: { ...next, enabledAt } });
    return this.toDto({ ...next, enabledAt });
  }

  // ------------------------------------------------------------- textos propios

  private async loadTemplates(): Promise<StoredTemplates> {
    const row = await this.admin.platformDunningSettings.findFirst({ select: { templates: true } });
    return storedTemplates(row?.templates);
  }

  async getTemplates(): Promise<DunningTemplatesDto> {
    const stored = await this.loadTemplates();
    return {
      templates: DUNNING_TEMPLATE_KINDS.map((kind) => {
        const t = stored[kind];
        return {
          kind,
          label: DUNNING_TEMPLATE_LABELS[kind],
          custom: t ? { subject: t.subject, body: t.body } : null,
          updatedAt: t?.updatedAt ?? null,
        };
      }),
    };
  }

  /** Guarda el texto propio de un paso (o lo quita con `null`: vuelve al de por defecto). */
  async setTemplate(
    kind: DunningTemplateKind,
    input: DunningTemplateInput | null,
  ): Promise<DunningTemplatesDto> {
    await this.loadSettings();
    const stored = await this.loadTemplates();
    if (input) {
      stored[kind] = {
        subject: input.subject,
        body: input.body,
        updatedAt: new Date().toISOString(),
      };
    } else {
      delete stored[kind];
    }
    await this.admin.platformDunningSettings.updateMany({
      data: { templates: Object.keys(stored).length ? (stored as object) : Prisma.DbNull },
    });
    return this.getTemplates();
  }

  /**
   * Vista previa de un correo con datos de ejemplo y la marca: el texto que
   * llega (sin guardar), el guardado o el de por defecto. «Cómo pagar» sale
   * con lo que de verdad está activo en la plataforma (pago a mano).
   */
  async previewTemplate(
    input: DunningTemplatePreviewInput,
    now = new Date(),
  ): Promise<DunningTemplatePreviewDto> {
    const stored = (await this.loadTemplates())[input.kind];
    const sent =
      input.subject !== undefined && input.body !== undefined
        ? { subject: input.subject, body: input.body }
        : null;
    if (sent) {
      const unknown = [
        ...dunningTemplateUnknownVariables(sent.subject),
        ...dunningTemplateUnknownVariables(sent.body),
      ];
      if (unknown.length) {
        throw new BadRequestException({
          code: 'invalid_template',
          message: `Variable desconocida: ${[...new Set(unknown)].map((u) => `{${u}}`).join(', ')}`,
        });
      }
    }
    const custom = sent ?? stored ?? null;
    const kind: DunningMessageKind = input.kind;
    const since = new Date(now.getTime() - 12 * DAY_MS);
    const message = dunningMessage(
      {
        kind,
        tenantName: 'Trasteros Ribera',
        planName: 'Pro',
        amount: 79,
        periods: 1,
        periodMonths: 1,
        since,
        daysOverdue: 12,
        billingMode: 'manual',
        sepaBounced: false,
        mandateSigned: false,
        cardError: null,
        suspendOn: kind === 'suspended' ? null : new Date(now.getTime() + 9 * DAY_MS),
        payment: await this.paymentOptions('manual', 'TrasterOS trasteros-ribera'),
        link: `${this.webBaseUrl}/settings/saas-billing`,
      },
      custom,
    );
    return { ...message, usingDefault: !custom };
  }

  // ------------------------------------------------------------- tarea diaria

  /**
   * Lo que hace la tarea diaria (y «Ejecutar ahora»): marca los impagos, avisa
   * al super admin, escala y suspende los extras impagados. Cada parte va por
   * su lado: si una falla, las demás siguen.
   */
  async runDaily(now = new Date()): Promise<DunningRunResultDto> {
    let failedParts = 0;
    const part = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        failedParts += 1;
        this.logger.error(`Recordatorios de impago (${name}): ${(err as Error).message}`);
        return fallback;
      }
    };
    const markedPastDue = await part('marcar impagos', () => this.markLapsedManualPastDue(now), 0);
    // Las promesas de pago que ya no hacen falta (pagó o venció) se cierran
    // antes del escalado: el que pagó no se cuenta y el que no, sigue.
    const promises = await part('promesas de pago', () => this.promises.settle(now), {
      paid: 0,
      expired: 0,
    });
    await part('avisos', () => this.notifyBillingAlerts(now), { pastDue: 0, misconfigured: 0 });
    const run = await part<DunningRunResultDto>('escalado', () => this.run(now), {
      evaluated: 0,
      reminders: 0,
      suspended: 0,
    });
    // Los extras que se cobran aparte: sus recordatorios antes de suspenderlos.
    const addonReminders = await part(
      'recordatorios de extras',
      async () => this.runAddonReminders(now, await this.promises.pausedNow(now)),
      0,
    );
    const addonsSuspended = await part(
      'extras',
      async () =>
        this.addons.suspendLapsedManualAddons(now, {
          // Con una promesa de pago vigente tampoco se le quitan los extras.
          skipTenantIds: await this.promises.pausedNow(now),
        }),
      0,
    );
    const enabled = run.enabled ?? (await this.loadSettings()).enabled;
    return {
      ...run,
      enabled,
      markedPastDue,
      addonsSuspended,
      addonReminders,
      promisesExpired: promises.expired,
      promisesPaid: promises.paid,
      failed: (run.failed ?? 0) + failedParts,
    };
  }

  // ------------------------------------------------- extras cobrados aparte

  /**
   * Cómo puede pagar un tenant lo que debe de un extra que se cobra aparte:
   * con tarjeta o Bizum en el TPV de la plataforma (vale para cualquier forma
   * de pago de la cuota: el extra va aparte) o por transferencia.
   */
  async addonPaymentOptions(tenantId: string): Promise<AddonPaymentOptionsDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { slug: true, name: true, billingExempt: true },
    });
    const opts = await this.paymentOptions('manual', `TrasterOS ${tenant?.slug ?? tenantId}`);
    if (tenant?.billingExempt) return { ...opts, cardEnabled: false, bizumEnabled: false };
    return opts;
  }

  /** Correo de un extra que se cobra aparte (al contratarlo o recordatorio). */
  private async sendAddonMessage(
    tenantId: string,
    tenantName: string,
    kind: AddonBillingMessageKind,
    addons: { name: string; months: number; amount: number }[],
    since: Date | null,
    suspendOn: Date | null,
  ): Promise<SendOutcome> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { billingEmail: true },
    });
    const to = await this.recipients(tenantId, tenant?.billingEmail ?? null);
    const message = addonBillingMessage({
      kind,
      tenantName,
      addons,
      since,
      suspendOn,
      payment: await this.addonPaymentOptions(tenantId),
      link: `${this.webBaseUrl}/settings/saas-billing`,
    });
    return this.send(to, message, 'addon_payment', tenantId);
  }

  /**
   * Mejora 6: al contratar un extra que se cobra aparte (paga a mano, o por
   * Stripe sin poder llevarlo en su suscripción), correo al tenant con el
   * importe y cómo pagarlo. Sin deuda (va en la cuota o en Stripe, en prueba,
   * exento) no hay correo. Nunca rompe la contratación.
   */
  @OnEvent(ADDON_CONTRACTED_EVENT, { async: true })
  async onAddonContracted(evt: AddonContractedEvent): Promise<void> {
    try {
      const row = await this.admin.tenantSubscriptionAddon.findUnique({
        where: { id: evt.tenantAddonId },
        select: {
          billingMode: true,
          suspendedAt: true,
          tenant: { select: { name: true, billingExempt: true } },
        },
      });
      if (!row || row.billingMode === 'stripe' || row.suspendedAt || row.tenant.billingExempt) {
        return;
      }
      const sub = await this.admin.tenantSubscription.findUnique({
        where: { tenantId: evt.tenantId },
        include: DUE_SUBSCRIPTION_INCLUDE,
      });
      if (!sub) return;
      const { dues } = await computeDues(this.admin, [sub], new Date());
      const due = dues.get(evt.tenantId)?.addons.find((a) => a.id === evt.tenantAddonId);
      if (!due?.overdue) return;
      await this.sendAddonMessage(
        evt.tenantId,
        row.tenant.name,
        'contracted',
        [{ name: due.name, months: due.overdue.periods, amount: due.overdue.amount }],
        null,
        null,
      );
    } catch (err) {
      this.logger.warn(
        `[extras] correo de contratación (${evt.tenantAddonId}): ${(err as Error).message}`,
      );
    }
  }

  /**
   * Recordatorios de impago de los extras que se cobran aparte (mismo
   * calendario que la cuota): un correo al día como mucho por tenant, con
   * todo lo que debe de sus extras y cómo pagarlo. La suspensión del extra
   * (`suspendLapsedManualAddons`) llega después de los dos recordatorios.
   * Devuelve cuántos correos ha enviado.
   */
  async runAddonReminders(now = new Date(), skipTenantIds?: Set<string>): Promise<number> {
    const tenants = await this.addons.addonDunningCandidates(now, {
      ...(skipTenantIds ? { skipTenantIds } : {}),
    });
    if (!tenants) return 0;
    let sent = 0;
    for (const t of tenants) {
      if (t.remindedToday) continue;
      const due = t.addons.filter(
        (a): a is typeof a & { step: 'reminder_1' | 'reminder_2' } =>
          a.step === 'reminder_1' || a.step === 'reminder_2',
      );
      if (due.length === 0) continue;
      try {
        // El recordatorio de la cuota ya salió esta mañana: el de los extras espera al día
        // siguiente (dos correos de pago el mismo día son uno de más).
        const quotaToday = await this.admin.platformDunningEvent.findFirst({
          where: {
            tenantId: t.tenantId,
            step: { in: ['reminder_1', 'reminder_2'] },
            sentAt: { gte: new Date(now.getTime() - 20 * 3_600_000) },
          },
          select: { id: true },
        });
        if (quotaToday) continue;
        // Se reserva antes de enviar: con «Ejecutar ahora» a la vez que el cron, solo sale uno.
        const claimed = await this.addons.claimAddonReminders(
          due.map((a) => ({ id: a.id, step: a.step, since: a.since, marks: a.marks })),
          now,
        );
        if (claimed.length === 0) continue;
        try {
          const kind: AddonBillingMessageKind = claimed.some((a) => a.step === 'reminder_2')
            ? 'reminder_2'
            : 'reminder_1';
          const since = t.addons.reduce<Date>(
            (min, a) => (a.since.getTime() < min.getTime() ? a.since : min),
            t.addons[0]!.since,
          );
          const suspendOn = due
            .map((a) => a.suspendOn)
            .filter((d): d is Date => !!d)
            .sort((a, b) => a.getTime() - b.getTime())[0];
          // Se queda anotado aunque no llegue (sin dirección): si no, nunca se suspendería.
          const outcome = await this.sendAddonMessage(
            t.tenantId,
            t.tenantName,
            kind,
            t.addons.map((a) => ({ name: a.name, months: a.months, amount: a.amount })),
            since,
            suspendOn ?? null,
          );
          if (outcome.delivered > 0) sent += 1;
        } catch (err) {
          // No salió por un fallo: se libera la reserva para reintentar mañana.
          await this.addons.releaseAddonReminders(
            claimed.map((c) => ({
              id: c.id,
              marks: {
                reminder1At: c.marks.reminder1At,
                reminder2At: c.marks.reminder2At,
                remindersFor: due.find((d) => d.id === c.id)?.marks.remindersFor ?? null,
              },
            })),
          );
          throw err;
        }
      } catch (err) {
        this.logger.error(
          `[extras] recordatorio de impago (${t.tenantId}): ${(err as Error).message}`,
        );
      }
    }
    return sent;
  }

  private async ownTenantId(): Promise<string | null> {
    const s = await this.admin.platformBillingSettings.findFirst({ select: { ownTenantId: true } });
    return s?.ownTenantId ?? null;
  }

  /**
   * Cuotas vencidas sin Stripe → «pago pendiente» (el banner del tenant), solo
   * si son impago de verdad: no lo que está en el banco, ni lo que espera
   * remesa con el mandato firmado, ni un cobro de tarjeta con reintentos, ni
   * de quien pidió la baja. Lo que se marcó antes y ahora se está cobrando
   * vuelve a estar al día. Se ejecuta siempre (aunque el escalado esté
   * apagado). El negocio propio de la plataforma no se toca.
   */
  async markLapsedManualPastDue(now = new Date()): Promise<number> {
    const own = await this.ownTenantId();
    const rows = await this.admin.tenantSubscription.findMany({
      where: {
        billingMode: { not: 'stripe' },
        // En recuperación no se toca ninguna suscripción de Stripe.
        ...(recoveryBlocksExternal() ? { stripeSubscriptionId: null } : {}),
        currentPeriodEnd: { lt: now },
        status: { in: ['active', 'past_due'] },
        plan: { priceMonthly: { gt: 0 } },
        tenant: { deletedAt: null, billingExempt: false, status: 'active' },
      },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (rows.length === 0) return 0;
    const { dues } = await computeDues(this.admin, rows, now);
    const toPastDue: string[] = [];
    const backToActive: string[] = [];
    for (const r of rows) {
      if (r.tenantId === own) continue;
      const due = dues.get(r.tenantId);
      if (!due) continue;
      if (r.status === 'active' && isClaimable(r, due)) toPastDue.push(r.id);
      // Se marcó antes y ahora se está cobrando (adeudo en el banco, esperando
      // remesa con el mandato firmado o tarjeta con reintentos): no es impago.
      if (r.status === 'past_due' && due.overdue && isBeingCollected(due.overdue)) {
        backToActive.push(r.id);
      }
    }
    if (backToActive.length > 0) {
      await this.admin.tenantSubscription.updateMany({
        where: {
          id: { in: backToActive },
          status: 'past_due',
          billingMode: { not: 'stripe' },
          ...(recoveryBlocksExternal() ? { stripeSubscriptionId: null } : {}),
        },
        data: { status: 'active' },
      });
    }
    if (toPastDue.length === 0) return 0;
    // Vuelve a comprobar estado y fecha: un pago que entre mientras tanto gana.
    const { count } = await this.admin.tenantSubscription.updateMany({
      where: { id: { in: toPastDue }, status: 'active', currentPeriodEnd: { lt: now } },
      data: { status: 'past_due' },
    });
    if (count > 0) {
      this.logger.log(`Recordatorios de impago: ${count} cuotas pasan a pago pendiente`);
    }
    return count;
  }

  /**
   * Avisos al super admin:
   * - un tenant pasa a «pago pendiente» (una vez por periodo impagado);
   * - cuotas domiciliadas que llevan días esperando a que se presente la
   *   remesa (resumen, como mucho uno por semana);
   * - una cuenta exenta o anonimizada sigue domiciliada o con la tarjeta
   *   guardada (no se le cobra, pero conviene pasarla a pago a mano).
   */
  async notifyBillingAlerts(now = new Date()): Promise<{ pastDue: number; misconfigured: number }> {
    const own = await this.ownTenantId();
    const [rows, misconfigured] = await Promise.all([
      this.admin.tenantSubscription.findMany({
        where: {
          OR: [
            { status: 'past_due' },
            { status: 'active', billingMode: 'sepa', currentPeriodEnd: { lt: now } },
          ],
          plan: { priceMonthly: { gt: 0 } },
          tenant: { deletedAt: null, billingExempt: false, status: 'active' },
        },
        include: DUE_SUBSCRIPTION_INCLUDE,
      }),
      this.admin.tenantSubscription.findMany({
        where: {
          billingMode: { in: ['sepa', 'redsys'] },
          OR: [{ tenant: { billingExempt: true } }, { tenant: { deletedAt: { not: null } } }],
        },
        include: { tenant: { select: { name: true, billingExempt: true, deletedAt: true } } },
      }),
    ]);
    const { dues } = await computeDues(this.admin, rows, now);
    let pastDueSent = 0;
    const awaiting: { name: string; days: number }[] = [];
    for (const sub of rows) {
      if (sub.tenantId === own) continue;
      const due = dues.get(sub.tenantId);
      const o = due?.overdue;
      if (!due || !o) continue;
      if (o.collecting === 'sepa_awaiting_remittance' && o.days >= SEPA_AWAITING_ALERT_DAYS) {
        awaiting.push({ name: sub.tenant.name, days: o.days });
      }
      if (sub.status !== 'past_due' || !isClaimable(sub, due)) continue;
      // Una vez por periodo impagado (la marca vive con los pasos del escalado:
      // al pagar o anular un pago cambia el periodo y vuelve a avisar). Con
      // Stripe la fecha «desde» puede ser futura y antes se avisaba cada día.
      try {
        await this.admin.platformDunningEvent.create({
          data: {
            tenantId: sub.tenantId,
            step: DUNNING_MARK_ALERT,
            periodEnd: sub.currentPeriodEnd,
          },
        });
      } catch (err) {
        if (isUniqueViolation(err)) continue;
        throw err;
      }
      await this.admin.superAdminNotification.create({
        data: {
          type: 'platform_billing.past_due',
          title: `${sub.tenant.name} tiene la cuota pendiente de pago`,
          body: `${formatEur(o.pendingAmount)} desde el ${formatDateLong(o.since)} (${MODE_LABEL[sub.billingMode] ?? sub.billingMode}).`,
          link: `/admin/tenants/${sub.tenantId}?tab=payments`,
        },
      });
      pastDueSent += 1;
    }
    if (awaiting.length > 0) {
      const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
      const already = await this.admin.superAdminNotification.findFirst({
        where: { type: 'platform_sepa.awaiting_remittance', createdAt: { gte: weekAgo } },
        select: { id: true },
      });
      if (!already) {
        const oldest = Math.max(...awaiting.map((a) => a.days));
        await this.admin.superAdminNotification.create({
          data: {
            type: 'platform_sepa.awaiting_remittance',
            title:
              awaiting.length === 1
                ? `La cuota domiciliada de ${awaiting[0]!.name} espera remesa`
                : `${awaiting.length} cuotas domiciliadas esperan remesa`,
            body: `Tienen la orden de domiciliación firmada y no se ha presentado su remesa (la más antigua, hace ${oldest} días). No se les reclama hasta que el banco devuelva el adeudo.`,
            link: '/admin/platform-sepa/remittances',
          },
        });
      }
    }
    let miscSent = 0;
    const monthAgo = new Date(now.getTime() - 30 * DAY_MS);
    for (const sub of misconfigured) {
      const link = `/admin/tenants/${sub.tenantId}?tab=payments`;
      const already = await this.admin.superAdminNotification.findFirst({
        where: { type: 'platform_billing.mode_mismatch', link, createdAt: { gte: monthAgo } },
        select: { id: true },
      });
      if (already) continue;
      const why = sub.tenant.deletedAt ? 'está anonimizada' : 'está exenta de pago';
      await this.admin.superAdminNotification.create({
        data: {
          type: 'platform_billing.mode_mismatch',
          title: `${sub.tenant.name} ${why} pero sigue en ${MODE_LABEL[sub.billingMode]}`,
          body: 'No se le cobra nada, pero conviene pasarla a pago a mano para que no aparezca en los cobros.',
          link,
        },
      });
      miscSent += 1;
    }
    return { pastDue: pastDueSent, misconfigured: miscSent };
  }

  /**
   * Escalado: a cada tenant con un impago le toca como mucho un paso por día
   * (recordatorio 1, recordatorio 2, suspensión), con los días de separación
   * configurados entre uno y otro. Un recordatorio que no llega (sin dirección
   * o bloqueada) no cuenta como dado: se avisa al super admin y no se avanza.
   */
  async run(now = new Date()): Promise<DunningRunResultDto> {
    assertRecoveryWriteAllowed('ejecutar los recordatorios de impago');
    const settings = await this.loadSettings();
    const result: DunningRunResultDto = {
      enabled: settings.enabled,
      evaluated: 0,
      reminders: 0,
      suspended: 0,
      undelivered: 0,
      failed: 0,
    };
    if (!settings.enabled) return result;
    const own = await this.ownTenantId();
    const rows = await this.admin.tenantSubscription.findMany({
      where: {
        status: 'past_due',
        plan: { priceMonthly: { gt: 0 } },
        tenant: { billingExempt: false, deletedAt: null, status: 'active' },
      },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (rows.length === 0) return result;
    const { ctx, dues } = await computeDues(this.admin, rows, now);
    const ids = rows.map((r) => r.tenantId);
    const [states, promises] = await Promise.all([
      loadDunningState(this.admin, ids),
      this.promises.activeFor(ids),
    ]);
    for (const row of rows) {
      if (row.tenantId === own) continue;
      const due = dues.get(row.tenantId);
      if (!due) continue;
      const decision = decideDunning({
        settings,
        sub: row,
        due,
        state: states.get(row.tenantId),
        promiseUntil: promises.get(row.tenantId)?.until ?? null,
        now,
      });
      if (!decision) continue;
      result.evaluated += 1;
      try {
        if (decision.action === 'paused') result.paused = (result.paused ?? 0) + 1;
        if (decision.action !== 'step') continue;
        const plan = decision.plan;
        const outcome = await this.applyStep(row, due, ctx, plan, now);
        if (outcome === 'reminded') result.reminders += 1;
        if (outcome === 'suspended') result.suspended += 1;
        if (outcome === 'undelivered') result.undelivered = (result.undelivered ?? 0) + 1;
      } catch (err) {
        result.failed = (result.failed ?? 0) + 1;
        this.logger.error(
          `Recordatorios de impago: fallo con el tenant ${row.tenantId}: ${(err as Error).message}`,
        );
      }
    }
    if (result.reminders || result.suspended || result.undelivered || result.failed) {
      this.logger.log(
        `Recordatorios de impago: ${result.reminders} recordatorios, ${result.suspended} suspensiones, ${result.undelivered} sin entregar, ${result.failed} fallos (de ${result.evaluated})`,
      );
    }
    return result;
  }

  /**
   * Vista previa: lo que haría hoy la tarea diaria, sin enviar ni suspender
   * nada (la misma decisión que `run`). Incluye las cuotas vencidas que la
   * tarea marcará antes como «pago pendiente». Con el escalado apagado, lo
   * que pasaría si se activara hoy.
   */
  async preview(now = new Date()): Promise<DunningPreviewDto> {
    const current = await this.loadSettings();
    const settings = current.enabled ? current : { ...current, enabledAt: now };
    const own = await this.ownTenantId();
    const rows = await this.admin.tenantSubscription.findMany({
      where: {
        OR: [
          { status: 'past_due' },
          { status: 'active', billingMode: { not: 'stripe' }, currentPeriodEnd: { lt: now } },
        ],
        plan: { priceMonthly: { gt: 0 } },
        tenant: { billingExempt: false, deletedAt: null, status: 'active' },
      },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    const ids = rows.map((r) => r.tenantId);
    const [{ dues }, states, promises, addonsToSuspend, billingEmails] = await Promise.all([
      computeDues(this.admin, rows, now),
      loadDunningState(this.admin, ids),
      this.promises.activeFor(ids),
      current.enabled
        ? this.addons
            .suspendLapsedManualAddons(now, {
              dryRun: true,
              skipTenantIds: await this.promises.pausedNow(now),
            })
            .catch(() => 0)
        : Promise.resolve(0),
      this.admin.tenant.findMany({
        where: { id: { in: ids } },
        select: { id: true, billingEmail: true },
      }),
    ]);
    const billingEmailOf = new Map(billingEmails.map((t) => [t.id, t.billingEmail]));
    const out: DunningPreviewDto = {
      enabled: current.enabled,
      date: MADRID_ISO_DAY.format(now),
      reminder1: [],
      reminder2: [],
      suspend: [],
      paused: [],
      waiting: 0,
      addonsToSuspend,
    };
    for (const row of rows) {
      if (row.tenantId === own) continue;
      const due = dues.get(row.tenantId);
      if (!due) continue;
      const promise = promises.get(row.tenantId) ?? null;
      const decision = decideDunning({
        settings,
        sub: row,
        due,
        state: states.get(row.tenantId),
        promiseUntil: promise?.until ?? null,
        now,
      });
      if (!decision) continue;
      if (decision.action === 'wait') {
        out.waiting += 1;
        continue;
      }
      const o = due.overdue!;
      const to = await this.recipients(row.tenantId, billingEmailOf.get(row.tenantId) ?? null);
      const blocked = to.length
        ? await this.admin.emailSuppression.count({
            where: { email: { in: to }, tenantId: null, scope: 'all' },
          })
        : 0;
      const item: DunningPreviewTenantDto = {
        tenantId: row.tenantId,
        tenantName: row.tenant.name,
        amount: o.pendingAmount,
        since: o.since.toISOString(),
        days: o.days,
        method: MODE_LABEL[row.billingMode] ?? row.billingMode,
        reason: this.previewReason(row, due, decision),
        recipients: to.length - blocked,
        willMarkPastDue: row.status !== 'past_due',
        suspendOn: decision.plan.suspendOn?.toISOString() ?? null,
      };
      if (decision.action === 'paused') {
        out.paused.push({ ...item, promiseUntil: promise!.until.toISOString().slice(0, 10) });
      } else if (decision.step === 'reminder_1') out.reminder1.push(item);
      else if (decision.step === 'reminder_2') out.reminder2.push(item);
      else out.suspend.push(item);
    }
    const byDays = (a: DunningPreviewTenantDto, b: DunningPreviewTenantDto) => b.days - a.days;
    for (const list of [out.reminder1, out.reminder2, out.suspend, out.paused]) list.sort(byDays);
    return out;
  }

  /** Por qué le toca lo que le toca, en palabras. */
  private previewReason(
    row: DueSubscriptionRow,
    due: SubscriptionDue,
    decision: DunningDecision,
  ): string {
    const o = due.overdue!;
    const base = `Debe ${formatEur(o.pendingAmount)} desde el ${formatDateLong(o.since)} (${o.days} días, ${MODE_LABEL[row.billingMode] ?? row.billingMode}).`;
    const done = decision.plan.steps.filter((s) => s.doneAt);
    const last = done[done.length - 1];
    const lastText = last
      ? ` ${last.step === 'reminder_1' ? 'Primer' : 'Segundo'} recordatorio el ${formatDateLong(last.doneAt!)}.`
      : '';
    if (decision.action !== 'step') return `${base} Tiene una promesa de pago.`;
    if (decision.step === 'suspend') return `${base}${lastText} Se suspendería hoy.`;
    if (decision.step === 'reminder_2') return `${base}${lastText}`;
    return `${base} Aún no se le ha avisado en este impago.`;
  }

  /** Da un paso: lo reserva, comprueba que sigue debiendo y lo ejecuta. */
  private async applyStep(
    row: DueSubscriptionRow,
    due: SubscriptionDue,
    ctx: DueContext,
    plan: DunningPlan,
    now: Date,
  ): Promise<StepOutcome> {
    const step = plan.next as DunningStep;
    const key = { tenantId: row.tenantId, step, periodEnd: row.currentPeriodEnd };
    try {
      await this.admin.platformDunningEvent.create({ data: { ...key, sentAt: now } });
    } catch (err) {
      if (isUniqueViolation(err)) return 'skipped';
      throw err;
    }
    const release = () =>
      this.admin.platformDunningEvent
        .delete({ where: { tenantId_step_periodEnd: key } })
        .catch(() => undefined);
    let suspended = false;
    try {
      // Un pago, una baja o una suspensión a mano entre la lectura y ahora ganan.
      const fresh = await this.admin.tenantSubscription.findUnique({
        where: { tenantId: row.tenantId },
        select: {
          status: true,
          currentPeriodEnd: true,
          tenant: { select: { status: true, deletedAt: true } },
        },
      });
      if (
        !fresh ||
        fresh.status !== 'past_due' ||
        fresh.currentPeriodEnd.getTime() !== row.currentPeriodEnd.getTime() ||
        fresh.tenant.status !== 'active' ||
        fresh.tenant.deletedAt
      ) {
        await release();
        return 'skipped';
      }
      if (step === 'suspend') {
        suspended = await this.suspendForNonpayment(row.tenantId, now);
        if (!suspended) {
          await release();
          return 'skipped';
        }
        const sent = await this.notify(row, due, ctx, 'suspended', null, now);
        await this.recordSent(key, due, sent);
        await this.afterSuspension(row, due, sent);
        return 'suspended';
      }
      const sent = await this.notify(row, due, ctx, step, plan.suspendOn, now);
      await this.recordSent(key, due, sent);
      if (sent.delivered === 0) {
        await release();
        await this.alertUndelivered(row.tenantId, row.tenant.name, sent, now);
        return 'undelivered';
      }
      return 'reminded';
    } catch (err) {
      // La suspensión ya hecha se queda; un recordatorio que no ha salido, no.
      if (!suspended) await release();
      throw err;
    }
  }

  /** Lo que se reclamaba y a quién se envió (historial de la pantalla). */
  private async recordSent(
    key: { tenantId: string; step: string; periodEnd: Date },
    due: SubscriptionDue,
    sent: SendOutcome,
  ): Promise<void> {
    const o = due.overdue!;
    await this.admin.platformDunningEvent
      .update({
        where: { tenantId_step_periodEnd: key },
        data: {
          amount: o.pendingAmount > 0 ? o.pendingAmount : o.amount,
          recipients: sent.to ?? [],
        },
      })
      .catch(() => undefined);
  }

  /**
   * Suspende por impago. En la misma transacción deja anotado el aviso del
   * día de la suspensión de los correos de ciclo de vida: este correo ya lo
   * es, así no le llegan dos distintos por lo mismo.
   */
  private async suspendForNonpayment(tenantId: string, at: Date): Promise<boolean> {
    return this.admin.$transaction(async (tx) => {
      const { count } = await tx.tenant.updateMany({
        where: { id: tenantId, status: 'active', deletedAt: null },
        data: { status: 'suspended', churnReason: 'nonpayment', canceledAt: at },
      });
      if (count !== 1) return false;
      await tx.tenantLifecycleEmail.createMany({
        data: [{ tenantId, type: `suspension_d0:${at.toISOString().slice(0, 10)}` }],
        skipDuplicates: true,
      });
      return true;
    });
  }

  /** Rastro y aviso al super admin de una suspensión automática. */
  private async afterSuspension(
    row: DueSubscriptionRow,
    due: SubscriptionDue,
    sent: SendOutcome,
  ): Promise<void> {
    const o = due.overdue!;
    await this.audit
      .write({
        tenantId: row.tenantId,
        userId: null,
        action: 'tenant.dunning_suspended',
        entityType: 'Tenant',
        entityId: row.tenantId,
        changes: {
          reason: 'nonpayment',
          since: o.since.toISOString(),
          days: o.days,
          amount: o.pendingAmount,
          periodEnd: row.currentPeriodEnd.toISOString(),
          emailDelivered: sent.delivered,
        },
        ipAddress: null,
        userAgent: null,
      })
      .catch(() => undefined);
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_dunning.suspended',
          title: `${row.tenant.name} suspendido por impago`,
          body:
            `Debe ${formatEur(o.pendingAmount)} desde el ${formatDateLong(o.since)} (${o.days} días).` +
            (sent.delivered === 0
              ? ` El aviso no le ha llegado${sent.problem ? ` (${sent.problem})` : ''}.`
              : ''),
          link: `/admin/tenants/${row.tenantId}?tab=payments`,
        },
      })
      .catch(() => undefined);
  }

  /** Un aviso de impago que no llega a nadie: el super admin tiene que saberlo. */
  private async alertUndelivered(
    tenantId: string,
    tenantName: string,
    sent: SendOutcome,
    now: Date,
  ): Promise<void> {
    const noRecipient = sent.recipients === 0;
    const type = noRecipient ? 'platform_dunning.no_recipient' : 'platform_dunning.undelivered';
    const link = `/admin/tenants/${tenantId}?tab=payments`;
    const already = await this.admin.superAdminNotification.findFirst({
      where: { type, link, createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } },
      select: { id: true },
    });
    if (already) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type,
          title: noRecipient
            ? `Sin email para avisar del impago de ${tenantName}`
            : `El aviso de impago de ${tenantName} no ha llegado`,
          body: noRecipient
            ? 'No tiene email de facturación ni propietarios con el email verificado. Los recordatorios no avanzan hasta que se le pueda avisar.'
            : `${sent.problem ?? 'La dirección no admite correos'}. Los recordatorios no avanzan hasta que le llegue un aviso: corrige la dirección o avísale por otra vía.`,
          link,
        },
      })
      .catch(() => undefined);
  }

  // ------------------------------------------------------------- correo

  /**
   * Destinatarios de los avisos: el email de facturación y los propietarios
   * con el email verificado (el de facturación puede estar vacío o ser de
   * una gestoría que no lo lee).
   */
  async recipients(tenantId: string, billingEmail: string | null): Promise<string[]> {
    const owners = await this.admin.user.findMany({
      where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
      select: { email: true },
    });
    const all = [billingEmail, ...owners.map((o) => o.email)]
      .filter((e): e is string => !!e)
      .map((e) => e.toLowerCase());
    return [...new Set(all)];
  }

  /**
   * Lo que de verdad puede usar para pagar (según lo activo en la plataforma).
   * Lo usa también el aviso de renovación a quien paga a mano.
   */
  async paymentOptions(billingMode: string, concept: string): Promise<DunningPaymentOptions> {
    const [redsys, sepa, billing] = await Promise.all([
      this.admin.platformRedsysSettings.findFirst({
        select: { enabled: true, bizumEnabled: true, merchantCode: true, secretKeyEncrypted: true },
      }),
      this.admin.platformSepaSettings.findFirst({ select: { creditorIbanEncrypted: true } }),
      this.admin.platformBillingSettings.findFirst({ select: { email: true } }),
    ]);
    // El TPV de la plataforma solo lo pueden usar quienes pagan a mano o con
    // la tarjeta guardada (Stripe y la domiciliación tienen su propio cobro).
    const tpv = !!(redsys?.enabled && redsys.merchantCode && redsys.secretKeyEncrypted);
    const cardEnabled = tpv && (billingMode === 'manual' || billingMode === 'redsys');
    let transferIban: string | null = null;
    if (sepa?.creditorIbanEncrypted) {
      try {
        transferIban = formatIban(
          this.crypto.decryptString(sepa.creditorIbanEncrypted, CREDITOR_AAD),
        );
      } catch {
        transferIban = null;
      }
    }
    return {
      cardEnabled,
      bizumEnabled: cardEnabled && !!redsys?.bizumEnabled,
      transferIban,
      transferConcept: concept,
      contactEmail: billing?.email ?? null,
    };
  }

  private async send(
    to: string[],
    message: { subject: string; html: string; text: string },
    kind: 'payment_pending' | 'addon_payment' = 'payment_pending',
    tenantId?: string,
  ): Promise<SendOutcome> {
    if (to.length === 0) return { delivered: 0, recipients: 0, problem: 'sin dirección' };
    let delivered = 0;
    const problems: string[] = [];
    for (const address of to) {
      try {
        const res = await this.email.sendRendered({
          to: address,
          kind,
          ...(tenantId ? { aboutTenantId: tenantId } : {}),
          ...message,
        });
        if (res.suppressed) problems.push(`${address}: ${res.suppressed}`);
        else delivered += 1;
      } catch (err) {
        problems.push(`${address}: no se ha podido enviar (${(err as Error).message})`);
      }
    }
    return { delivered, recipients: to.length, to, problem: problems.join('; ') || null };
  }

  /**
   * Aviso de impago con lo que debe de verdad (la definición única: las
   * cuotas impagadas con el cupón si le toca, en su ciclo) y cómo pagarlo.
   */
  private async notify(
    row: DueSubscriptionRow,
    due: SubscriptionDue,
    ctx: DueContext,
    kind: DunningMessageKind,
    suspendOn: Date | null,
    now: Date,
  ): Promise<SendOutcome> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: row.tenantId },
      select: { billingEmail: true, slug: true },
    });
    const to = await this.recipients(row.tenantId, tenant?.billingEmail ?? null);
    if (to.length === 0) return { delivered: 0, recipients: 0, problem: 'sin dirección' };
    const o = due.overdue!;
    const unpaid = o.installments.filter((i) => !i.inBank);
    const card =
      row.billingMode === 'redsys'
        ? await this.admin.platformRedsysCard.findUnique({
            where: { tenantId: row.tenantId },
            select: { lastError: true },
          })
        : null;
    const templateKind = TEMPLATE_OF[kind];
    const custom = templateKind ? (await this.loadTemplates())[templateKind] : undefined;
    const message = dunningMessage(
      {
        kind,
        tenantName: row.tenant.name,
        planName: row.plan.name,
        amount: o.pendingAmount > 0 ? o.pendingAmount : o.amount,
        periods: unpaid.length || o.periods,
        periodMonths: o.periodMonths,
        since: o.since,
        daysOverdue: Math.max(0, Math.floor((now.getTime() - o.since.getTime()) / DAY_MS)),
        billingMode: row.billingMode,
        sepaBounced: o.sepaBounced,
        mandateSigned: !!ctx.sepa.get(row.tenantId)?.mandateSigned,
        cardError: card?.lastError ?? null,
        suspendOn,
        payment: await this.paymentOptions(
          row.billingMode,
          `TrasterOS ${tenant?.slug ?? row.tenant.name}`,
        ),
        link: `${this.webBaseUrl}/settings/saas-billing`,
      },
      custom ?? null,
    );
    return this.send(to, message, 'payment_pending', row.tenantId);
  }

  // ------------------------------------------------------------- a mano

  /** Carga una suscripción con su deuda, o lanza si no se le puede reclamar. */
  private async claimableDue(
    tenantId: string,
    now: Date,
  ): Promise<{ row: DueSubscriptionRow; due: SubscriptionDue; ctx: DueContext }> {
    const row = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (!row) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    if (row.tenant.deletedAt || row.tenant.status === 'cancelled' || row.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_not_live',
        message: 'Está dado de baja o anonimizado: no se le reclama la cuota.',
      });
    }
    if (row.tenant.billingExempt) {
      throw new BadRequestException({
        code: 'nothing_overdue',
        message: 'Es una cuenta exenta de pago.',
      });
    }
    const { ctx, dues } = await computeDues(this.admin, [row], now);
    const due = dues.get(tenantId)!;
    if (!due.overdue) {
      throw new BadRequestException({
        code: 'nothing_overdue',
        message: 'No tiene cuotas pendientes de pago.',
      });
    }
    return { row, due, ctx };
  }

  /**
   * «Enviar recordatorio ahora» desde Cobros pendientes o «Hoy»: el aviso de
   * impago, sin contar como paso del escalado. Acepta las cuotas vencidas que
   * aún no han pasado a «pago pendiente». Uno cada 24 horas por tenant (también
   * frente a los del escalado).
   */
  async remindNow(tenantId: string, now = new Date()): Promise<{ recipients: number }> {
    assertRecoveryWriteAllowed('enviar un recordatorio de impago');
    const { row, due, ctx } = await this.claimableDue(tenantId, now);
    const o = due.overdue!;
    if (isBeingCollected(o) || o.pendingAmount <= 0) {
      throw new ConflictException({
        code: 'payment_in_progress',
        message:
          o.collecting === 'sepa_awaiting_remittance'
            ? 'Tiene la orden de domiciliación firmada y la cuota espera a que se presente la remesa: no es un impago.'
            : o.collecting === 'sepa_bank'
              ? 'El adeudo de la cuota está en el banco: espera a que se confirme o se devuelva.'
              : 'El cobro con su tarjeta guardada está en curso o le quedan reintentos.',
      });
    }
    const promise = (await this.promises.activeFor([tenantId])).get(tenantId);
    if (promise && promisePausesOn(promise.until, now)) {
      throw new ConflictException({
        code: 'payment_promise_active',
        message: `Tiene una promesa de pago hasta el ${formatDateLong(new Date(promise.until.getTime() + 12 * 60 * 60 * 1000))}: no se le reclama hasta entonces. Quítala si quieres avisarle ya.`,
      });
    }
    if (isGoingAway(row, due)) {
      throw new BadRequestException({
        code: 'cancel_requested',
        message: 'Ha pedido la baja: ya no se le envían recordatorios (la deuda queda anotada).',
      });
    }
    const last = await this.admin.platformDunningEvent.findFirst({
      where: {
        tenantId,
        step: { in: ['reminder_1', 'reminder_2', DUNNING_MARK_MANUAL] },
        sentAt: { gt: new Date(now.getTime() - MANUAL_REMINDER_COOLDOWN_MS) },
      },
      orderBy: { sentAt: 'desc' },
      select: { sentAt: true },
    });
    if (last) {
      const when = last.sentAt.toLocaleString('es-ES', {
        timeZone: 'Europe/Madrid',
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
      });
      throw new ConflictException({
        code: 'reminder_recently_sent',
        message: `Ya se le envió un aviso el ${when}. Podrás enviar otro cuando pasen 24 horas.`,
      });
    }
    const settings = await this.loadSettings();
    let suspendOn: Date | null = null;
    if (settings.enabled && row.tenant.status === 'active') {
      const states = await loadDunningState(this.admin, [tenantId]);
      suspendOn = dunningPlanFor(
        settings,
        row,
        o,
        states.get(tenantId),
        now,
        promise?.until ?? null,
      ).suspendOn;
    }
    // Solo se le habla de la suspensión si está suspendido por impago.
    const kind: DunningMessageKind =
      row.tenant.status === 'suspended' && row.tenant.churnReason === 'nonpayment'
        ? 'still_suspended'
        : 'manual';
    const sent = await this.notify(row, due, ctx, kind, suspendOn, now);
    if (sent.delivered === 0) {
      await this.alertUndelivered(tenantId, row.tenant.name, sent, now);
      throw new ConflictException({
        code: 'reminder_not_delivered',
        message:
          sent.recipients === 0
            ? 'No tiene email de facturación ni propietarios con el email verificado: no se ha enviado nada.'
            : `No se ha podido enviar: ${sent.problem ?? 'la dirección no admite correos'}.`,
      });
    }
    await this.admin.platformDunningEvent.create({
      data: {
        tenantId,
        step: DUNNING_MARK_MANUAL,
        periodEnd: now,
        sentAt: now,
        amount: o.pendingAmount,
        recipients: sent.to ?? [],
      },
    });
    return { recipients: sent.delivered };
  }

  /**
   * El banco ha devuelto un adeudo SEPA: aviso al tenant al momento. Si ya debe
   * la cuota, es el aviso de impago (cuenta como recordatorio a mano); si aún
   * no ha vencido nada, un aviso de la devolución.
   */
  async notifySepaBounced(tenantId: string, amount: number, now = new Date()): Promise<void> {
    const row = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (
      !row ||
      row.tenant.deletedAt ||
      row.tenant.status === 'cancelled' ||
      row.tenant.billingExempt
    ) {
      return;
    }
    const { ctx, dues } = await computeDues(this.admin, [row], now);
    const due = dues.get(tenantId)!;
    const paused = (await this.promises.pausedNow(now)).has(tenantId);
    if (due.overdue && isClaimable(row, due) && !paused) {
      const sent = await this.notify(row, due, ctx, 'manual', null, now);
      if (sent.delivered > 0) {
        await this.admin.platformDunningEvent.create({
          data: {
            tenantId,
            step: DUNNING_MARK_MANUAL,
            periodEnd: now,
            sentAt: now,
            amount: due.overdue.pendingAmount,
            recipients: sent.to ?? [],
          },
        });
      } else {
        await this.alertUndelivered(tenantId, row.tenant.name, sent, now);
      }
      return;
    }
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { billingEmail: true, slug: true },
    });
    const to = await this.recipients(tenantId, tenant?.billingEmail ?? null);
    const sent = await this.send(
      to,
      sepaBounceMessage({
        tenantName: row.tenant.name,
        amount,
        payment: await this.paymentOptions('sepa', `TrasterOS ${tenant?.slug ?? row.tenant.name}`),
        link: `${this.webBaseUrl}/settings/saas-billing`,
      }),
      'payment_pending',
      tenantId,
    );
    if (sent.delivered === 0) await this.alertUndelivered(tenantId, row.tenant.name, sent, now);
  }
}
