import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import {
  describePushDevice,
  isAllowedPushEndpoint,
  isStaffPushType,
  quietMinutesLeft,
  resolveNoticeDelivery,
  type PushSubscribeInput,
  type StaffPushDeviceDto,
  type StaffPushTestResultDto,
} from '@storageos/shared';
import webpush from 'web-push';

import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import {
  noticeSilencedByTenant,
  shouldReceiveNotice,
  STAFF_NOTICE_USER_SELECT,
} from '../../common/staff-notice-recipient';
import {
  DOMAIN_EVENTS,
  type CustomerNotifyPayload,
  type DomainEventPayload,
  type UnitRequestResolvedPayload,
} from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import {
  digestNotice,
  minutesOfDay,
  NoticeHoldService,
  type HeldBatch,
  type HeldNotice,
} from '../notice-hold/notice-hold.service';

import type { Env } from '../../config/env.schema';

/** Un servicio de push que no responde no puede retener a los demás. */
const SEND_TIMEOUT_MS = 10_000;
/** Pasado un día, un aviso ya no sirve (por defecto se guardaban cuatro semanas). */
const SEND_TTL_SECONDS = 24 * 60 * 60;
const SEND_PARALLEL = 20;
/** Contacto del servidor ante los servicios de push; Apple rechaza un `.local`. */
const FALLBACK_SUBJECT = 'mailto:info@trasteros.pro';

export interface PushPayload {
  title: string;
  body?: string;
  url?: string;
}

/** Aviso al inquilino: si lleva `en`, se usa con quien tiene su área en inglés. */
export type CustomerPushPayload = PushPayload & { en?: { title: string; body?: string } };

export interface PushTarget {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * Notificaciones Web Push para el inquilino (PWA del portal) y para el equipo
 * (PWA del panel: las notificaciones de la campana que piden actuar). Si no hay claves
 * VAPID configuradas, queda **desactivado** (no-op) — dev/test/CI no necesitan
 * claves. Las suscripciones del navegador se guardan en `push_subscriptions`.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly publicKey: string | null;
  private readonly enabled: boolean;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
    private readonly admin: PrismaAdminService,
    private readonly holds: NoticeHoldService,
  ) {
    const pub = config.get('VAPID_PUBLIC_KEY', { infer: true });
    const priv = config.get('VAPID_PRIVATE_KEY', { infer: true });
    const configured = config.get('VAPID_SUBJECT', { infer: true });
    const subject = !configured || configured.endsWith('.local') ? FALLBACK_SUBJECT : configured;
    this.enabled = Boolean(pub && priv);
    this.publicKey = pub ?? null;
    if (this.enabled) {
      webpush.setVapidDetails(subject, pub!, priv!);
    }
  }

  getPublicKey(): string | null {
    return this.enabled ? this.publicKey : null;
  }

  async subscribe(tenantId: string, customerId: string, input: PushSubscribeInput): Promise<void> {
    await this.prisma.withTenant(async (tx) => {
      // El `endpoint` (URL de PushManager del navegador) es único global, no
      // por customer — reutilizar el mismo navegador/dispositivo con OTRA
      // sesión de portal (equipo compartido, distinto inquilino) reasigna
      // legítimamente la suscripción a quien esté logueado ahora. Se deja
      // pasar (bloquearlo rompería ese caso legítimo), pero se deja rastro
      // si el `customerId` cambia — quien conociera el endpoint de otro
      // inquilino podría, si no, robarle la suscripción en silencio.
      const existing = await tx.pushSubscription.findUnique({
        where: { endpoint: input.endpoint },
        select: { customerId: true },
      });
      if (existing && existing.customerId !== customerId) {
        this.logger.warn(
          `Suscripción push reasignada: endpoint ya pertenecía a customer ${existing.customerId}, ahora a ${customerId} (tenant ${tenantId})`,
        );
      }
      await tx.pushSubscription.upsert({
        where: { endpoint: input.endpoint },
        create: {
          tenantId,
          customerId,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
        },
        update: {
          tenantId,
          customerId,
          userId: null,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
        },
      });
    }, tenantId);
  }

  async unsubscribe(tenantId: string, customerId: string, endpoint: string): Promise<void> {
    // Scoping por customer: un inquilino solo puede borrar SUS suscripciones,
    // no la de otro que conociera el endpoint.
    await this.prisma.withTenant(
      (tx) => tx.pushSubscription.deleteMany({ where: { tenantId, customerId, endpoint } }),
      tenantId,
    );
  }

  /** Envía un push a todas las suscripciones del cliente; limpia las caducadas. */
  async sendToCustomer(
    tenantId: string,
    customerId: string,
    message: CustomerPushPayload,
  ): Promise<void> {
    if (!this.enabled) return;
    const { en, ...base } = message;
    const english =
      !!en &&
      (
        await this.admin.customer.findFirst({
          where: { id: customerId, tenantId },
          select: { locale: true },
        })
      )?.locale === 'en';
    const payload: PushPayload = english ? { ...base, ...en } : base;
    const subs = await this.prisma.withTenant(
      (tx) => tx.pushSubscription.findMany({ where: { tenantId, customerId } }),
      tenantId,
    );
    await this.deliver(tenantId, subs, payload);
  }

  // --- Equipo del tenant (PWA del panel) ---

  /** Activa el push en este dispositivo para un usuario del equipo. */
  async subscribeUser(
    tenantId: string,
    userId: string,
    input: PushSubscribeInput,
    userAgent?: string,
  ): Promise<void> {
    const device = userAgent ? { userAgent: userAgent.slice(0, 400) } : {};
    // El navegador puede estar suscrito ya en otro negocio (la misma persona
    // en dos empresas): con RLS no se ve esa fila y el alta chocaría con el
    // endpoint único. Se quita la de fuera y el dispositivo pasa a este.
    await this.admin.pushSubscription.deleteMany({
      where: { endpoint: input.endpoint, tenantId: { not: tenantId } },
    });
    await this.prisma.withTenant(
      (tx) =>
        tx.pushSubscription.upsert({
          where: { endpoint: input.endpoint },
          create: {
            tenantId,
            userId,
            endpoint: input.endpoint,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            ...device,
          },
          // El mismo navegador pasa a ser de quien lo activa ahora.
          update: {
            tenantId,
            userId,
            customerId: null,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            ...device,
          },
        }),
      tenantId,
    );
  }

  async unsubscribeUser(tenantId: string, userId: string, endpoint: string): Promise<void> {
    await this.prisma.withTenant(
      (tx) => tx.pushSubscription.deleteMany({ where: { tenantId, userId, endpoint } }),
      tenantId,
    );
  }

  /** ¿Este dispositivo tiene el push activado para este usuario? */
  async isUserSubscribed(tenantId: string, userId: string, endpoint: string): Promise<boolean> {
    const n = await this.prisma.withTenant(
      (tx) => tx.pushSubscription.count({ where: { tenantId, userId, endpoint } }),
      tenantId,
    );
    return n > 0;
  }

  /** Los dispositivos donde el usuario tiene los avisos activados. */
  async listUserDevices(
    tenantId: string,
    userId: string,
    currentEndpoint?: string,
  ): Promise<StaffPushDeviceDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.pushSubscription.findMany({
          where: { tenantId, userId },
          orderBy: { createdAt: 'desc' },
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      label: describePushDevice(r.userAgent),
      createdAt: r.createdAt.toISOString(),
      current: r.endpoint === currentEndpoint,
    }));
  }

  async removeUserDevice(tenantId: string, userId: string, id: string): Promise<boolean> {
    const { count } = await this.prisma.withTenant(
      (tx) => tx.pushSubscription.deleteMany({ where: { tenantId, userId, id } }),
      tenantId,
    );
    return count > 0;
  }

  /** «Enviarme una prueba»: a todos sus dispositivos, sin silencio ni agrupado. */
  async sendTestToUser(tenantId: string, userId: string): Promise<StaffPushTestResultDto> {
    const subs = await this.prisma.withTenant(
      (tx) => tx.pushSubscription.findMany({ where: { tenantId, userId } }),
      tenantId,
    );
    return this.deliver(tenantId, subs, {
      title: 'Prueba de avisos',
      body: 'Si lees esto, los avisos de TrasterOS llegan a este dispositivo.',
      url: '/settings/profile?tab=notices',
    });
  }

  /**
   * Push al equipo de una notificación del panel, solo de las que pueden llegar
   * al móvil (`STAFF_PUSH_TYPES`): a quien ve ese local y lo tiene elegido en
   * su perfil.
   */
  async sendToStaff(
    tenantId: string,
    n: {
      type: string;
      title: string;
      body?: string | null;
      link?: string | null;
      facilityId?: string | null;
      userId?: string | null;
    },
  ): Promise<void> {
    if (!this.enabled || !isStaffPushType(n.type)) return;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, deletedAt: true, timezone: true },
    });
    if (!tenant || noticeSilencedByTenant(tenant, n.type)) return;
    const subs = await this.staffSubscriptions(tenantId);
    const allowed = subs.filter(
      (s) => s.userId && s.user && shouldReceiveNotice(s.userId, s.user, n, 'push'),
    );
    // Quien está en silencio o agrupando lo recibirá después (una vez, no uno
    // por dispositivo).
    const held = new Set<string>();
    for (const s of new Map(allowed.map((a) => [a.userId!, a])).values()) {
      const wait = await this.holds.holdIfNeeded({
        channel: 'push',
        tenantId,
        userId: s.userId!,
        timezone: tenant.timezone,
        prefs: s.user!.notificationPrefs,
        notice: n,
      });
      if (wait) held.add(s.userId!);
    }
    await this.deliver(
      tenantId,
      allowed.filter((s) => !held.has(s.userId!)),
      this.staffPayload(n),
    );
  }

  /** Lo que estaba esperando para una persona, en un solo aviso. */
  async sendDigest(batch: HeldBatch, now = new Date()): Promise<void> {
    if (!this.enabled) return;
    const { tenantId, userId } = batch;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, deletedAt: true, timezone: true },
    });
    if (!tenant) return;
    const subs = (await this.staffSubscriptions(tenantId)).filter((s) => s.userId === userId);
    const user = subs[0]?.user;
    if (!user) return;
    // Puede haber cambiado lo que quiere recibir, o sus permisos.
    const notices = batch.notices.filter(
      (n) =>
        !noticeSilencedByTenant(tenant, n.type) && shouldReceiveNotice(userId, user, n, 'push'),
    );
    if (notices.length === 0) return;
    // Si entretanto ha puesto (o alargado) el silencio, sigue esperando.
    const quiet = quietMinutesLeft(
      resolveNoticeDelivery(user.notificationPrefs).quiet,
      minutesOfDay(tenant.timezone, now),
    );
    if (quiet > 0) {
      for (const notice of notices) {
        await this.holds.holdIfNeeded({
          channel: 'push',
          tenantId,
          userId,
          timezone: tenant.timezone,
          prefs: user.notificationPrefs,
          notice,
          now,
        });
      }
      return;
    }
    await this.holds.afterDigest(batch, user.notificationPrefs);
    await this.deliver(tenantId, subs, this.staffPayload(digestNotice(notices)));
  }

  private staffSubscriptions(tenantId: string) {
    return this.prisma.withTenant(
      (tx) =>
        tx.pushSubscription.findMany({
          where: { tenantId, userId: { not: null }, user: { isActive: true } },
          include: { user: { select: STAFF_NOTICE_USER_SELECT } },
        }),
      tenantId,
    );
  }

  private staffPayload(n: HeldNotice): PushPayload {
    return {
      title: n.title,
      ...(n.body ? { body: n.body } : {}),
      url: n.link ?? '/notifications',
    };
  }

  /** Envía a cada suscripción; borra las que el navegador ya no acepta. */
  private async deliver(
    tenantId: string,
    subs: PushTarget[],
    payload: PushPayload,
  ): Promise<StaffPushTestResultDto> {
    const result = { sent: 0, failed: 0 };
    for (let i = 0; i < subs.length; i += SEND_PARALLEL) {
      await Promise.all(
        subs.slice(i, i + SEND_PARALLEL).map(async (sub) => {
          const outcome = await this.sendOne(sub, payload);
          if (outcome === 'sent') result.sent += 1;
          else result.failed += 1;
          if (outcome !== 'gone') return;
          // Suscripción caducada/cancelada: la borramos.
          await this.prisma.withTenant(
            (tx) => tx.pushSubscription.deleteMany({ where: { id: sub.id } }),
            tenantId,
          );
        }),
      );
    }
    return result;
  }

  /**
   * Envía un aviso a una suscripción. `gone` = el navegador ya no la acepta
   * (404/410) y quien la guarda debe borrarla. No lanza.
   */
  async sendOne(
    sub: PushTarget,
    payload: PushPayload,
  ): Promise<'sent' | 'gone' | 'failed' | 'blocked'> {
    // Modo recuperación: no sale ningún aviso y NO se cuenta como enviado.
    if (recoveryBlocksExternal()) {
      this.logger.warn('[push] modo recuperación: aviso bloqueado, no enviado');
      return 'blocked';
    }
    if (!this.enabled) return 'failed';
    // Una guardada antes de que se comprobara la dirección: fuera.
    if (!isAllowedPushEndpoint(sub.endpoint)) return 'gone';
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
        { timeout: SEND_TIMEOUT_MS, TTL: SEND_TTL_SECONDS },
      );
      return 'sent';
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return 'gone';
      this.logger.warn(`[push] envío fallido (${status ?? 'err'}) a ${sub.endpoint.slice(0, 40)}…`);
      return 'failed';
    }
  }

  // --- Listeners: avisamos al inquilino de eventos sobre sus facturas ---

  @OnEvent(DOMAIN_EVENTS.invoice_overdue, { async: true, promisify: true })
  async onInvoiceOverdue(p: DomainEventPayload): Promise<void> {
    if (!p.customerId) return;
    const num = nested(p.scope, 'invoice', 'number');
    await this.sendToCustomer(p.tenantId, p.customerId, {
      title: num ? `Factura ${num} vencida` : 'Tienes una factura vencida',
      body: 'Entra en tu portal para regularizar el pago.',
      en: {
        title: num ? `Invoice ${num} overdue` : 'You have an overdue invoice',
        body: 'Go to your customer area to settle it.',
      },
      url: '/portal/login',
    });
  }

  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(p: DomainEventPayload): Promise<void> {
    if (!p.customerId) return;
    const num = nested(p.scope, 'invoice', 'number');
    await this.sendToCustomer(p.tenantId, p.customerId, {
      title: num ? `Pago recibido — ${num}` : 'Pago recibido',
      body: 'Gracias, hemos registrado tu pago.',
      en: {
        title: num ? `Payment received — ${num}` : 'Payment received',
        body: 'Thank you, your payment has been recorded.',
      },
      url: '/portal/login',
    });
  }

  /**
   * Contrato que vence en ≤30 días (cron `contracts.ending-soon`, que lo emite
   * una sola vez por contrato). Solo se avisa si sigue activo y sin renovación
   * automática: con la baja ya pedida o con renovación automática el aviso
   * confundiría al inquilino. En su idioma y con enlace a sus contratos.
   */
  @OnEvent(DOMAIN_EVENTS.contract_ending_soon, { async: true, promisify: true })
  async onContractEndingSoon(p: DomainEventPayload): Promise<void> {
    if (!p.customerId) return;
    const contract = p.scope.contract;
    if (!contract || typeof contract !== 'object') return;
    const { status, autoRenew, endDate } = contract as {
      status?: unknown;
      autoRenew?: unknown;
      endDate?: unknown;
    };
    if (status !== 'active' || autoRenew === true) return;
    const customer = await this.admin.customer.findFirst({
      where: { id: p.customerId, tenantId: p.tenantId, deletedAt: null },
      select: { locale: true },
    });
    if (!customer) return;
    await this.sendToCustomer(
      p.tenantId,
      p.customerId,
      contractEndingSoonPush({
        locale: customer.locale,
        unitCode: nested(p.scope, 'unit', 'code') ?? null,
        endDate: typeof endDate === 'string' && endDate ? endDate : null,
      }),
    );
  }

  // --- Listeners: cerramos el loop cuando el staff resuelve algo del inquilino ---

  @OnEvent(DOMAIN_EVENTS.incident_resolved, { async: true, promisify: true })
  async onIncidentResolved(p: CustomerNotifyPayload): Promise<void> {
    await this.sendToCustomer(p.tenantId, p.customerId, {
      title: p.title,
      body: p.body,
      url: p.url ?? '/portal/login',
      ...(p.en ? { en: p.en } : {}),
    });
  }

  @OnEvent(DOMAIN_EVENTS.access_code_used, { async: true, promisify: true })
  async onAccessCodeUsed(p: CustomerNotifyPayload): Promise<void> {
    await this.sendToCustomer(p.tenantId, p.customerId, {
      title: p.title,
      body: p.body,
      url: p.url ?? '/portal/login',
      ...(p.en ? { en: p.en } : {}),
    });
  }

  @OnEvent(DOMAIN_EVENTS.unit_request_resolved, { async: true, promisify: true })
  async onUnitRequestResolved(p: UnitRequestResolvedPayload): Promise<void> {
    const what = p.request === 'change' ? 'cambio de trastero' : 'trastero';
    const title =
      p.outcome === 'moved'
        ? 'Cambio de trastero hecho'
        : p.outcome === 'handled'
          ? `Hemos atendido tu solicitud de ${what}`
          : `Hemos revisado tu solicitud de ${what}`;
    const lead = p.outcome === 'rejected' ? 'No hemos podido atenderla.' : '';
    const leadEn = p.outcome === 'rejected' ? 'We could not accept it.' : '';
    await this.sendToCustomer(p.tenantId, p.customerId, {
      en: {
        title: p.outcome === 'moved' ? 'Unit change done' : 'About your storage unit request',
        body:
          [leadEn, p.note].filter(Boolean).join(' ') || 'See the details in your customer area.',
      },
      title,
      body:
        [lead, p.note].filter(Boolean).join(' ') || 'Tienes los detalles en tu área de clientes.',
      url: '/portal/login',
    });
  }
}

function nested(scope: Record<string, unknown>, a: string, b: string): string | undefined {
  const inner = scope[a];
  if (inner && typeof inner === 'object') {
    const v = (inner as Record<string, unknown>)[b];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

/**
 * Texto del aviso «tu contrato vence pronto» en el idioma del inquilino
 * (`es` o `en`). Abre sus contratos en el área de clientes.
 */
export function contractEndingSoonPush(args: {
  locale: string | null | undefined;
  unitCode: string | null;
  endDate: string | null;
}): PushPayload {
  const en = args.locale === 'en';
  const when = args.endDate
    ? new Date(`${args.endDate}T00:00:00Z`).toLocaleDateString(en ? 'en-GB' : 'es-ES', {
        timeZone: 'UTC',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })
    : null;
  const url = '/portal/consume?tab=contratos';
  if (en) {
    return {
      title: 'Your contract ends soon',
      body: `${args.unitCode ? `Your rental of unit ${args.unitCode}` : 'Your rental'} ends ${
        when ? `on ${when}` : 'soon'
      }. If you want to stay, contact us from your customer area.`,
      url,
    };
  }
  return {
    title: 'Tu contrato vence pronto',
    body: `${args.unitCode ? `El alquiler del trastero ${args.unitCode}` : 'Tu alquiler'} termina${
      when ? ` el ${when}` : ' en breve'
    }. Si quieres seguir, escríbenos desde tu área de clientes.`,
    url,
  };
}
