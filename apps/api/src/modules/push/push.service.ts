import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { isAllowedPushEndpoint, isStaffPushType, type PushSubscribeInput } from '@storageos/shared';
import webpush from 'web-push';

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
  async sendToCustomer(tenantId: string, customerId: string, payload: PushPayload): Promise<void> {
    if (!this.enabled) return;
    const subs = await this.prisma.withTenant(
      (tx) => tx.pushSubscription.findMany({ where: { tenantId, customerId } }),
      tenantId,
    );
    await this.deliver(tenantId, subs, payload);
  }

  // --- Equipo del tenant (PWA del panel) ---

  /** Activa el push en este dispositivo para un usuario del equipo. */
  async subscribeUser(tenantId: string, userId: string, input: PushSubscribeInput): Promise<void> {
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
          },
          // El mismo navegador pasa a ser de quien lo activa ahora.
          update: {
            tenantId,
            userId,
            customerId: null,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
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
      select: { status: true, deletedAt: true },
    });
    if (noticeSilencedByTenant(tenant, n.type)) return;
    const subs = await this.prisma.withTenant(
      (tx) =>
        tx.pushSubscription.findMany({
          where: { tenantId, userId: { not: null }, user: { isActive: true } },
          include: { user: { select: STAFF_NOTICE_USER_SELECT } },
        }),
      tenantId,
    );
    const allowed = subs.filter(
      (s) => s.userId && s.user && shouldReceiveNotice(s.userId, s.user, n, 'push'),
    );
    await this.deliver(tenantId, allowed, {
      title: n.title,
      ...(n.body ? { body: n.body } : {}),
      url: n.link ?? '/notifications',
    });
  }

  /** Envía a cada suscripción; borra las que el navegador ya no acepta. */
  private async deliver(tenantId: string, subs: PushTarget[], payload: PushPayload): Promise<void> {
    for (let i = 0; i < subs.length; i += SEND_PARALLEL) {
      await Promise.all(
        subs.slice(i, i + SEND_PARALLEL).map(async (sub) => {
          if ((await this.sendOne(sub, payload)) !== 'gone') return;
          // Suscripción caducada/cancelada: la borramos.
          await this.prisma.withTenant(
            (tx) => tx.pushSubscription.deleteMany({ where: { id: sub.id } }),
            tenantId,
          );
        }),
      );
    }
  }

  /**
   * Envía un aviso a una suscripción. `gone` = el navegador ya no la acepta
   * (404/410) y quien la guarda debe borrarla. No lanza.
   */
  async sendOne(sub: PushTarget, payload: PushPayload): Promise<'sent' | 'gone' | 'failed'> {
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
    await this.sendToCustomer(p.tenantId, p.customerId, {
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
