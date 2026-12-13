import { createHmac, randomBytes } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Queue } from 'bullmq';

import { CryptoService } from '../../common/crypto/crypto.service';
import { zonedDayStart, zonedNextDayStart } from '../../common/format';
import { checkOutboundUrlShape } from '../../common/security/safe-http-post';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { failedJobsSince } from '../queues/failed-jobs';
import { JOB_WEBHOOK_DELIVER, QUEUE_WEBHOOKS } from '../queues/queues.module';

import { sampleWebhookData } from './webhook-events';
import { WebhookHealthService } from './webhook-health.service';
import {
  MAX_JOB_PRIORITY,
  MAX_WEBHOOKS_PER_TENANT,
  PREVIOUS_SECRET_GRACE_MS,
  RETRY_ALL_BATCH,
  STUCK_AFTER_MS,
  STUCK_EXPIRES_AFTER_MS,
  WEBHOOK_JOB_OPTIONS,
  webhookRetryDelay,
} from './webhook-limits';

import type { RequestMeta } from '../auth/auth.service';
import type { Prisma, Webhook, WebhookDelivery } from '@storageos/database';
import type {
  CreateWebhookInput,
  UpdateWebhookInput,
  WebhookDeliveryDto,
  WebhookDto,
  WebhookEventType,
  WebhookRetryAllResultDto,
  WebhookTestEvent,
  WebhookTestResultDto,
  WebhookWithSecretDto,
} from '@storageos/shared';

interface DeliverJobData {
  deliveryId: string;
  tenantId: string;
}

const SECRET_PREFIX = 'whsec_';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLEANUP_BATCH = 5_000;
const JOB_PAGE = 1_000;
/** Tope de envíos atascados que se tratan en cada repaso. */
const STUCK_PER_RUN = 2_000;
const PAUSED_MESSAGE =
  'No se ha enviado: el webhook está en pausa porque fallaba siempre. Reintenta cuando lo reactives.';

function generateSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/**
 * Construye el header `X-Storageos-Signature` con formato Stripe-like:
 *   `t=<unixSeconds>,v1=<hmacSha256Hex>`
 * sobre `${timestamp}.${body}`.
 */
export function buildWebhookSignature(args: {
  secret: string;
  payload: unknown;
  timestamp?: number;
}): { header: string; timestamp: number; body: string; v1: string } {
  const timestamp = args.timestamp ?? Math.floor(Date.now() / 1000);
  const body = JSON.stringify(args.payload);
  const v1 = createHmac('sha256', args.secret).update(`${timestamp}.${body}`).digest('hex');
  return { header: `t=${timestamp},v1=${v1}`, timestamp, body, v1 };
}

function isTestPayload(payload: unknown): boolean {
  return !!payload && typeof payload === 'object' && (payload as { test?: unknown }).test === true;
}

/** Un envío cuyo contenido se borró (la persona pidió el borrado de sus datos). */
export function isErasedPayload(payload: unknown): boolean {
  return !!payload && typeof payload === 'object' && Object.keys(payload).length === 0;
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    @InjectQueue(QUEUE_WEBHOOKS) private readonly queue: Queue,
    private readonly health: WebhookHealthService,
  ) {}

  // ---------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------

  async list(tenantId: string): Promise<WebhookDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) => tx.webhook.findMany({ orderBy: [{ createdAt: 'desc' }] }),
      tenantId,
    );
    if (rows.length === 0) return [];
    const failed = await this.prisma.withTenant(
      (tx) => tx.$queryRaw<{ webhook_id: string; count: number }[]>`
        SELECT webhook_id, count(*)::int AS count
        FROM webhook_deliveries
        WHERE tenant_id = ${tenantId}::uuid
          AND status = 'failed'
          AND payload <> '{}'::jsonb
          AND COALESCE(payload->>'test', '') <> 'true'
        GROUP BY webhook_id`,
      tenantId,
    );
    const byHook = new Map(failed.map((f) => [f.webhook_id, f.count]));
    return rows.map((r) => this.toDto(r, byHook.get(r.id) ?? 0));
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateWebhookInput;
    meta: RequestMeta;
  }): Promise<WebhookWithSecretDto> {
    assertWebhookUrlAllowed(args.input.url);
    assertHttps(args.input.url);
    const active = await this.prisma.withTenant(
      (tx) => tx.webhook.count({ where: { isActive: true, revokedAt: null } }),
      args.tenantId,
    );
    if (active >= MAX_WEBHOOKS_PER_TENANT) {
      throw new BadRequestException({
        code: 'webhook_limit_reached',
        message: `Puedes tener como mucho ${MAX_WEBHOOKS_PER_TENANT} webhooks activos. Revoca alguno que no uses.`,
      });
    }
    const secret = generateSecret();
    const encryptedSecret = this.crypto.encryptString(secret, args.tenantId);
    const data: Prisma.WebhookUncheckedCreateInput = {
      tenantId: args.tenantId,
      name: args.input.name,
      url: args.input.url,
      secret: encryptedSecret,
      events: args.input.events,
    };
    const created = await this.prisma.withTenant(
      (tx) => tx.webhook.create({ data }),
      args.tenantId,
    );
    await this.writeAudit('integration.webhook_created', args, created.id);
    return { ...this.toDto(created), secret };
  }

  async update(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: UpdateWebhookInput;
    meta: RequestMeta;
  }): Promise<WebhookDto> {
    const current = await this.findOrThrow(args.tenantId, args.id);
    if (current.revokedAt) {
      throw new BadRequestException({
        code: 'webhook_revoked',
        message: 'Este webhook está revocado y ya no se puede cambiar: crea otro.',
      });
    }
    const data: Prisma.WebhookUncheckedUpdateInput = {};
    if (args.input.name !== undefined) data.name = args.input.name;
    if (args.input.url !== undefined) {
      assertWebhookUrlAllowed(args.input.url);
      // Una dirección `http://` antigua se puede seguir guardando tal cual.
      if (args.input.url !== current.url) assertHttps(args.input.url);
      data.url = args.input.url;
      // Otra dirección empieza de cero (si estaba en pausa, falta probarla).
      if (args.input.url !== current.url) {
        data.failingSince = null;
        data.consecutiveFailures = 0;
      }
    }
    if (args.input.events !== undefined) data.events = args.input.events;
    if (args.input.isActive !== undefined) data.isActive = args.input.isActive;
    const updated = await this.prisma.withTenant(
      (tx) => tx.webhook.update({ where: { id: args.id }, data }),
      args.tenantId,
    );
    // Qué ha cambiado (sin valores: la URL puede llevar un token del destino).
    const fields = (['name', 'url', 'events', 'isActive'] as const).filter(
      (f) => args.input[f] !== undefined,
    );
    await this.writeAudit('integration.webhook_updated', args, args.id, { fields });
    return this.toDto(updated);
  }

  async revoke(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
  }): Promise<WebhookDto> {
    await this.findOrThrow(args.tenantId, args.id);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.webhook.update({
          where: { id: args.id },
          data: { isActive: false, revokedAt: new Date() },
        }),
      args.tenantId,
    );
    await this.writeAudit('integration.webhook_revoked', args, args.id);
    return this.toDto(updated);
  }

  async rotateSecret(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
  }): Promise<WebhookWithSecretDto> {
    const current = await this.findOrThrow(args.tenantId, args.id);
    const secret = generateSecret();
    const encryptedSecret = this.crypto.encryptString(secret, args.tenantId);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.webhook.update({
          where: { id: args.id },
          data: {
            secret: encryptedSecret,
            previousSecret: current.secret,
            previousSecretExpiresAt: new Date(Date.now() + PREVIOUS_SECRET_GRACE_MS),
          },
        }),
      args.tenantId,
    );
    await this.writeAudit('integration.webhook_secret_rotated', args, args.id);
    return { ...this.toDto(updated), secret };
  }

  // ---------------------------------------------------------------
  // Deliveries
  // ---------------------------------------------------------------

  async listDeliveries(
    tenantId: string,
    webhookId: string,
    args: {
      limit?: number;
      cursor?: string;
      status?: 'pending' | 'success' | 'failed';
      fromDate?: Date;
      toDate?: Date;
      /** Día `YYYY-MM-DD` del negocio. */
      fromDay?: string;
      /** Día `YYYY-MM-DD` del negocio, incluido entero. */
      toDay?: string;
    } = {},
  ): Promise<{ items: WebhookDeliveryDto[]; nextCursor: string | null }> {
    await this.findOrThrow(tenantId, webhookId);
    if (args.cursor && !UUID_REGEX.test(args.cursor)) {
      throw new BadRequestException({
        code: 'invalid_cursor',
        message: 'La página pedida no es válida. Vuelve a cargar la lista.',
      });
    }
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const where: Prisma.WebhookDeliveryWhereInput = { webhookId };
    if (args.status) where.status = args.status;
    let from = args.fromDate;
    let toExclusive: Date | undefined;
    if (args.fromDay || args.toDay) {
      const tz =
        (
          await this.admin.tenant.findUnique({
            where: { id: tenantId },
            select: { timezone: true },
          })
        )?.timezone ?? 'Europe/Madrid';
      if (args.fromDay) from = zonedDayStart(args.fromDay, tz);
      if (args.toDay) toExclusive = zonedNextDayStart(args.toDay, tz);
    }
    if (from || args.toDate || toExclusive) {
      where.createdAt = {
        ...(from ? { gte: from } : {}),
        ...(toExclusive ? { lt: toExclusive } : args.toDate ? { lte: args.toDate } : {}),
      };
    }
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.webhookDelivery.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
        }),
      tenantId,
    );
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    return {
      items: items.map((d) => this.toDeliveryDto(d)),
      nextCursor: hasMore && last ? last.id : null,
    };
  }

  /**
   * Reintento manual de un delivery que quedo en `failed` (intentos
   * agotados). Resetea contador, vuelve a pending y encola un nuevo job
   * BullMQ con la misma politica de retry.
   *
   * Solo es valido para deliveries `failed`: si esta `pending` ya hay un
   * job en cola y reintentar lo duplicaria; si esta `success` no hay nada
   * que reintentar.
   */
  async retryDelivery(args: {
    tenantId: string;
    webhookId: string;
    deliveryId: string;
  }): Promise<{ queued: true }> {
    // Verificar webhook -> tenant.
    const hook = await this.findOrThrow(args.tenantId, args.webhookId);
    const delivery = await this.prisma.withTenant(
      (tx) =>
        tx.webhookDelivery.findFirst({
          where: { id: args.deliveryId, webhookId: args.webhookId },
        }),
      args.tenantId,
    );
    if (!delivery) {
      throw new NotFoundException({
        code: 'delivery_not_found',
        message: 'Envío no encontrado.',
      });
    }
    assertCanRetry(hook);
    if (isErasedPayload(delivery.payload)) {
      throw new BadRequestException({
        code: 'delivery_data_erased',
        message: 'Este envío ya no se puede repetir: sus datos se borraron.',
      });
    }
    // Reserva atómica: solo pasa de `failed` a `pending` una vez (dos clics o
    // dos pestañas no encolan el envío dos veces).
    const { count } = await this.prisma.withTenant(
      (tx) =>
        tx.webhookDelivery.updateMany({
          where: { id: args.deliveryId, webhookId: args.webhookId, status: 'failed' },
          data: {
            status: 'pending',
            attempts: 0,
            errorMessage: null,
            statusCode: null,
            scheduledFor: new Date(),
            deliveredAt: null,
          },
        }),
      args.tenantId,
    );
    if (count === 0) {
      throw new BadRequestException({
        code: 'delivery_not_retryable',
        message: 'Solo se pueden reintentar los envíos que han fallado.',
      });
    }
    try {
      await this.addJob(args.deliveryId, args.tenantId);
    } catch (err) {
      this.logger.error(`Reintento sin encolar ${args.deliveryId}: ${(err as Error).message}`);
      // Vuelve a «fallido» para que se pueda pedir otra vez.
      await this.admin.webhookDelivery.updateMany({
        where: { id: args.deliveryId, status: 'pending' },
        data: { status: 'failed', errorMessage: 'No se pudo poner en cola el reintento.' },
      });
      throw queueUnavailable();
    }
    return { queued: true };
  }

  /**
   * «Reintentar todos los fallidos» de un webhook: por tandas, del más antiguo
   * al más reciente. Las pruebas y los envíos con los datos borrados no entran.
   */
  async retryAllFailed(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
  }): Promise<WebhookRetryAllResultDto> {
    assertCanRetry(await this.findOrThrow(args.tenantId, args.id));
    // Reserva atómica: dos clics a la vez no encolan lo mismo dos veces.
    const reserved = await this.admin.$queryRaw<{ id: string }[]>`
      UPDATE webhook_deliveries
      SET status = 'pending', attempts = 0, error_message = NULL, status_code = NULL,
          delivered_at = NULL, scheduled_for = now()
      WHERE id IN (
        SELECT id FROM webhook_deliveries
        WHERE webhook_id = ${args.id}::uuid
          AND tenant_id = ${args.tenantId}::uuid
          AND status = 'failed'
          AND payload <> '{}'::jsonb
          AND COALESCE(payload->>'test', '') <> 'true'
        ORDER BY created_at
        LIMIT ${RETRY_ALL_BATCH}::int
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id`;
    const ids = reserved.map((r) => r.id).sort();
    if (ids.length > 0) {
      try {
        await this.dropFailedJobs(new Set(ids));
        const first = Math.max((await this.waitingOf(args.tenantId)) - ids.length, 0);
        await this.queue.addBulk(
          ids.map((deliveryId, i) => ({
            name: JOB_WEBHOOK_DELIVER,
            data: { deliveryId, tenantId: args.tenantId } satisfies DeliverJobData,
            opts: { ...WEBHOOK_JOB_OPTIONS, priority: Math.min(first + i + 1, MAX_JOB_PRIORITY) },
          })),
        );
      } catch (err) {
        this.logger.error(`Reintento en bloque sin encolar: ${(err as Error).message}`);
        await this.admin.webhookDelivery.updateMany({
          where: { id: { in: ids }, status: 'pending' },
          data: { status: 'failed', errorMessage: 'No se pudo poner en cola el reintento.' },
        });
        throw queueUnavailable();
      }
      await this.writeAudit('integration.webhook_retried_all', args, args.id, {
        queued: ids.length,
      });
    }
    const [left] = await this.admin.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM webhook_deliveries
      WHERE webhook_id = ${args.id}::uuid AND status = 'failed'
        AND payload <> '{}'::jsonb AND COALESCE(payload->>'test', '') <> 'true'`;
    return { queued: ids.length, remaining: left?.count ?? 0 };
  }

  /**
   * Despacha un evento de dominio a todos los webhooks activos del tenant
   * suscritos a ese eventType. Crea las filas `WebhookDelivery` con
   * `status='pending'` y encola los jobs BullMQ. Nunca falla en caliente:
   * cualquier error de DB se logea pero no propaga al emisor del evento.
   */
  async dispatch(
    tenantId: string,
    eventType: WebhookEventType,
    payload: Record<string, unknown>,
    /** No enviar a los que también están suscritos a este (alias antiguos). */
    opts: { exceptEvent?: WebhookEventType } = {},
  ): Promise<void> {
    try {
      // Usamos admin: el dispatcher se invoca desde listeners de eventos
      // (`@OnEvent`) que no siempre tienen tenant context inyectado.
      const hooks = await this.admin.webhook.findMany({
        where: {
          tenantId,
          // Un negocio dado de baja ya no avisa a nadie.
          tenant: { deletedAt: null, status: { not: 'cancelled' } },
          isActive: true,
          revokedAt: null,
          events: { has: eventType },
          ...(opts.exceptEvent ? { NOT: { events: { has: opts.exceptEvent } } } : {}),
        },
      });
      if (hooks.length === 0) return;
      for (const hook of hooks) {
        // Cada webhook por separado: que uno falle no deja sin aviso a los demás.
        try {
          await this.enqueueDelivery(hook, eventType, { ...payload, type: eventType });
        } catch (err) {
          this.logger.error(
            `dispatch webhook fallo webhook=${hook.id} event=${eventType}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `dispatch webhook fallo tenant=${tenantId} event=${eventType}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** ¿Hay algún webhook activo suscrito? (evita consultas para nadie). */
  async hasSubscribers(tenantId: string, eventType: WebhookEventType): Promise<boolean> {
    const count = await this.admin.webhook.count({
      where: { tenantId, isActive: true, revokedAt: null, events: { has: eventType } },
    });
    return count > 0;
  }

  /**
   * Envío de prueba a UN webhook: entrega real (firmada como las demás y con
   * sus reintentos) con datos de ejemplo del evento elegido y `test: true`,
   * aunque el webhook no esté suscrito a ese evento. Queda en sus envíos.
   */
  async sendTest(args: {
    tenantId: string;
    userId: string;
    id: string;
    event: WebhookTestEvent;
    meta: RequestMeta;
  }): Promise<WebhookTestResultDto> {
    const hook = await this.findOrThrow(args.tenantId, args.id);
    if (!hook.isActive || hook.revokedAt) {
      throw new BadRequestException({
        code: 'webhook_inactive',
        message: 'El webhook está desactivado: actívalo antes de enviar una prueba.',
      });
    }
    const payload = {
      ...sampleWebhookData(args.tenantId, args.event),
      test: true,
      type: args.event,
    };
    // En pausa, la prueba es de un solo intento: se pide para saber ya si funciona.
    const deliveryId = await this.enqueueDelivery(
      hook,
      args.event,
      payload,
      hook.pausedAt ? { attempts: 1 } : {},
    );
    await this.audit.write({
      action: 'integration.webhook_test_sent',
      tenantId: args.tenantId,
      userId: args.userId,
      entityType: 'Webhook',
      entityId: hook.id,
      changes: { event: args.event },
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
    return { deliveryId, event: args.event };
  }

  /** Crea la fila del envío (firmada) y la pone en la cola de entrega. */
  private async enqueueDelivery(
    hook: Webhook,
    eventType: string,
    payload: Record<string, unknown>,
    jobOptions: { attempts?: number } = {},
  ): Promise<string> {
    const secret = this.crypto.decryptString(hook.secret, hook.tenantId);
    const { header } = buildWebhookSignature({ secret, payload });
    // En pausa no se llama al destino, pero el aviso queda guardado para
    // reintentarlo después.
    const held = !!hook.pausedAt && !isTestPayload(payload);
    const delivery = await this.admin.webhookDelivery.create({
      data: {
        tenantId: hook.tenantId,
        webhookId: hook.id,
        eventType,
        payload: payload as Prisma.InputJsonValue,
        signature: header,
        scheduledFor: new Date(),
        ...(held ? { status: 'failed', errorMessage: PAUSED_MESSAGE } : {}),
      },
    });
    if (held) return delivery.id;
    try {
      await this.addJob(delivery.id, hook.tenantId, jobOptions);
    } catch (err) {
      // La fila queda `pending` y el repaso de envíos atascados la recoge.
      this.logger.error(`Envío sin encolar ${delivery.id}: ${(err as Error).message}`);
    }
    return delivery.id;
  }

  /**
   * Reparto justo entre negocios: la prioridad es el turno dentro de lo que ese
   * negocio ya tiene esperando (menor sale antes). El primer aviso de cualquiera
   * pasa por delante del número 500 de quien ha soltado una avalancha.
   */
  private async addJob(
    deliveryId: string,
    tenantId: string,
    options: { attempts?: number } = {},
  ): Promise<void> {
    const waiting = await this.waitingOf(tenantId);
    await this.queue.add(JOB_WEBHOOK_DELIVER, { deliveryId, tenantId } satisfies DeliverJobData, {
      ...WEBHOOK_JOB_OPTIONS,
      ...options,
      priority: Math.min(Math.max(waiting, 1), MAX_JOB_PRIORITY),
    });
  }

  /** Envíos de un negocio que ya deberían estar saliendo (sin contar reintentos futuros). */
  private async waitingOf(tenantId: string): Promise<number> {
    try {
      return await this.admin.webhookDelivery.count({
        where: { tenantId, status: 'pending', scheduledFor: { lte: new Date() } },
      });
    } catch (err) {
      // Sin el dato sale con turno normal: no es motivo para no enviar.
      this.logger.warn(`Turno del envío sin calcular: ${(err as Error).message}`);
      return 1;
    }
  }

  /**
   * Envíos que siguen `pending` tras una hora sin ningún trabajo vivo en la
   * cola (Redis caído al encolar, trabajo descartado…). Los de las últimas 24 h
   * se vuelven a encolar; los más antiguos quedan fallidos, y el negocio puede
   * reintentarlos a mano.
   */
  async requeueStuck(now = new Date()): Promise<{ requeued: number; expired: number }> {
    const stuckBefore = new Date(now.getTime() - STUCK_AFTER_MS);
    // Primero las filas y después la cola: un trabajo que acaba entre medias ya
    // no deja su fila pendiente.
    const rows = await this.admin.webhookDelivery.findMany({
      where: {
        status: 'pending',
        createdAt: { lt: stuckBefore },
        scheduledFor: { lt: stuckBefore },
      },
      select: { id: true, tenantId: true, scheduledFor: true },
      orderBy: { scheduledFor: 'asc' },
    });
    if (rows.length === 0) return { requeued: 0, expired: 0 };
    const alive = await this.liveDeliveryIds();
    const stuck = rows.filter((r) => !alive.has(r.id)).slice(0, STUCK_PER_RUN);
    if (stuck.length === 0) return { requeued: 0, expired: 0 };
    await this.dropFailedJobs(new Set(stuck.map((r) => r.id)));

    const expiredBefore = now.getTime() - STUCK_EXPIRES_AFTER_MS;
    const old = stuck.filter((r) => r.scheduledFor.getTime() < expiredBefore);
    const { count: expired } = await this.admin.webhookDelivery.updateMany({
      where: { id: { in: old.map((r) => r.id) }, status: 'pending' },
      data: {
        status: 'failed',
        errorMessage: 'No llegó a enviarse y ha pasado más de un día. Puedes reintentarlo.',
      },
    });

    let requeued = 0;
    for (const r of stuck) {
      if (r.scheduledFor.getTime() < expiredBefore) continue;
      const { count } = await this.admin.webhookDelivery.updateMany({
        where: { id: r.id, status: 'pending', scheduledFor: r.scheduledFor },
        data: { scheduledFor: now },
      });
      if (count === 0) continue;
      await this.addJob(r.id, r.tenantId);
      requeued += 1;
    }
    return { requeued, expired };
  }

  /**
   * Quita los trabajos fallidos de unos envíos que el repaso se queda a su cargo:
   * si siguieran en la cola, «Reintentar» de «Sistema y colas» podría relanzar el
   * antiguo a la vez que el nuevo y el destino lo recibiría dos veces.
   */
  private async dropFailedJobs(deliveryIds: Set<string>): Promise<void> {
    for (const job of await failedJobsSince(this.queue, 0)) {
      const id = (job.data as DeliverJobData | undefined)?.deliveryId;
      if (!id || !deliveryIds.has(id)) continue;
      // Si otra persona lo acaba de mover o borrar, no hay nada que quitar.
      await job.remove().catch(() => undefined);
    }
  }

  /** Envíos que tienen un trabajo esperando, aplazado o en marcha. */
  private async liveDeliveryIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (let start = 0; ; start += JOB_PAGE) {
      const jobs = await this.queue.getJobs(
        ['active', 'waiting', 'delayed', 'paused', 'prioritized', 'waiting-children'],
        start,
        start + JOB_PAGE - 1,
      );
      for (const job of jobs) {
        const id = (job?.data as DeliverJobData | undefined)?.deliveryId;
        if (id) ids.add(id);
      }
      // `getJobs` pagina cada estado por separado: se sigue mientras alguno devuelva.
      if (jobs.length === 0) return ids;
    }
  }

  // ---------------------------------------------------------------
  // Helpers (publicos para el processor)
  // ---------------------------------------------------------------

  async findDeliveryForProcessing(deliveryId: string): Promise<
    | (WebhookDelivery & {
        webhook: Webhook & { tenant: { status: string; deletedAt: Date | null } };
      })
    | null
  > {
    return this.admin.webhookDelivery.findUnique({
      where: { id: deliveryId },
      include: { webhook: { include: { tenant: { select: { status: true, deletedAt: true } } } } },
    });
  }

  decryptWebhookSecret(envelope: string, tenantId: string): string {
    return this.crypto.decryptString(envelope, tenantId);
  }

  async markDeliverySuccess(args: {
    deliveryId: string;
    statusCode: number;
    responseBody: string;
    attempts: number;
    signature?: string;
  }): Promise<void> {
    const delivery = await this.admin.webhookDelivery.update({
      where: { id: args.deliveryId },
      data: {
        status: 'success',
        statusCode: args.statusCode,
        responseBody: args.responseBody.slice(0, 4096),
        attempts: args.attempts,
        deliveredAt: new Date(),
        errorMessage: null,
        ...(args.signature ? { signature: args.signature } : {}),
      },
      select: { webhookId: true },
    });
    await this.health.recordSuccess(delivery.webhookId);
  }

  async markDeliveryAttempt(args: {
    deliveryId: string;
    statusCode: number | null;
    errorMessage: string;
    attempts: number;
    isFinal: boolean;
    signature?: string;
    /** Se llamó al destino y no respondió bien: cuenta para la pausa automática. */
    destinationFailed?: boolean;
  }): Promise<void> {
    const delivery = await this.admin.webhookDelivery.update({
      where: { id: args.deliveryId },
      data: {
        status: args.isFinal ? 'failed' : 'pending',
        statusCode: args.statusCode,
        errorMessage: args.errorMessage.slice(0, 2000),
        attempts: args.attempts,
        // Cuándo toca el siguiente intento (lo mira el repaso de atascados).
        ...(args.isFinal
          ? {}
          : { scheduledFor: new Date(Date.now() + webhookRetryDelay(args.attempts)) }),
        ...(args.signature ? { signature: args.signature } : {}),
      },
      select: { webhookId: true, payload: true },
    });
    if (args.destinationFailed && !isTestPayload(delivery.payload)) {
      await this.health.recordFailure(delivery.webhookId);
    }
  }

  // ---------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------

  private async findOrThrow(tenantId: string, id: string): Promise<Webhook> {
    const row = await this.prisma.withTenant(
      (tx) => tx.webhook.findFirst({ where: { id } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({ code: 'webhook_not_found', message: 'Webhook no encontrado' });
    }
    return row;
  }

  private async writeAudit(
    action: string,
    args: { tenantId: string; userId: string; meta: RequestMeta },
    entityId: string,
    changes?: Prisma.InputJsonValue,
  ): Promise<void> {
    await this.audit.write({
      action,
      tenantId: args.tenantId,
      userId: args.userId,
      entityType: 'Webhook',
      entityId,
      ...(changes ? { changes } : {}),
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }

  private toDto(w: Webhook, failedDeliveries = 0): WebhookDto {
    return {
      id: w.id,
      name: w.name,
      url: w.url,
      events: w.events as WebhookEventType[],
      isActive: w.isActive,
      createdAt: w.createdAt.toISOString(),
      revokedAt: w.revokedAt?.toISOString() ?? null,
      pausedAt: w.pausedAt?.toISOString() ?? null,
      failingSince: w.failingSince?.toISOString() ?? null,
      failedDeliveries,
    };
  }

  private toDeliveryDto(d: WebhookDelivery): WebhookDeliveryDto {
    return {
      id: d.id,
      webhookId: d.webhookId,
      eventType: d.eventType,
      payload: (d.payload ?? {}) as Record<string, unknown>,
      signature: d.signature,
      attempts: d.attempts,
      status: d.status as 'pending' | 'success' | 'failed',
      statusCode: d.statusCode,
      responseBody: d.responseBody,
      errorMessage: d.errorMessage,
      scheduledFor: d.scheduledFor.toISOString(),
      deliveredAt: d.deliveredAt?.toISOString() ?? null,
      createdAt: d.createdAt.toISOString(),
    };
  }

  // ---------------------------------------------------------------
  // Cleanup (Fase 16A.1)

  /** Días que se guardan los envíos: lo elegido en el panel o, si no, lo del servidor. */
  async retention(
    serverDays: number,
  ): Promise<{ retentionDays: number; customDays: number | null }> {
    const row = await this.admin.platformWebhookSettings.findUnique({ where: { id: 1 } });
    const customDays = row?.retentionDays ?? null;
    return { retentionDays: customDays ?? serverDays, customDays };
  }

  async setRetention(retentionDays: number | null): Promise<void> {
    await this.admin.platformWebhookSettings.upsert({
      where: { id: 1 },
      create: { id: 1, retentionDays },
      update: { retentionDays },
    });
  }

  /**
   * Borra los envíos anteriores al corte, de cualquier estado (un `pending` de
   * hace semanas ya no está en la cola). La tabla crece sin tope porque cada
   * `dispatch` genera una fila. NO se borran los `webhooks` ni los `api_keys`:
   * son configuración del tenant.
   *
   * Va por tandas para no bloquear la tabla. Con `budgetMs` para al pasar ese
   * tiempo y devuelve `remaining: true` (la purga a mano no puede tardar más de
   * lo que aguanta la petición).
   */
  async cleanupDeliveries(
    olderThanDays = 30,
    opts: { budgetMs?: number; batchSize?: number } = {},
  ): Promise<{ deleted: number; remaining: boolean }> {
    const startedAt = Date.now();
    const cutoff = new Date(startedAt - olderThanDays * 24 * 60 * 60 * 1000);
    const batch = opts.batchSize ?? CLEANUP_BATCH;
    let deleted = 0;
    for (;;) {
      const count = await this.admin.$executeRaw`
        DELETE FROM webhook_deliveries
        WHERE id IN (
          SELECT id FROM webhook_deliveries
          WHERE created_at < ${cutoff}
          ORDER BY created_at
          LIMIT ${batch}::int
        )`;
      deleted += count;
      if (count < batch) return { deleted, remaining: false };
      if (opts.budgetMs !== undefined && Date.now() - startedAt >= opts.budgetMs) {
        return { deleted, remaining: true };
      }
    }
  }

  /** Limpieza que deja constancia de cuándo fue, cuánto borró y si falló. */
  async runCleanup(
    olderThanDays: number,
    opts: { automatic: boolean; budgetMs?: number },
  ): Promise<{ deleted: number; remaining: boolean }> {
    const startedAt = Date.now();
    const record = (deleted: number, errorMessage: string | null) =>
      this.admin.platformWebhookCleanupRun.create({
        data: {
          automatic: opts.automatic,
          retentionDays: olderThanDays,
          deleted,
          durationMs: Date.now() - startedAt,
          errorMessage,
        },
      });
    let result: { deleted: number; remaining: boolean };
    try {
      result = await this.cleanupDeliveries(
        olderThanDays,
        opts.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {},
      );
    } catch (err) {
      await record(0, (err as Error).message.slice(0, 500)).catch(() => undefined);
      throw err;
    }
    await record(result.deleted, null);
    return result;
  }

  /**
   * Stats agregadas del estado actual de `webhook_deliveries` (global,
   * cross-tenant) para el panel admin, en una sola pasada por la tabla.
   */
  async getCleanupStats(olderThanDays = 30): Promise<WebhookCleanupStats> {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
    const rows = await this.admin.$queryRaw<
      { status: string; count: number; eligible: number; oldest: Date; newest: Date }[]
    >`
      SELECT status,
             count(*)::int AS count,
             (count(*) FILTER (WHERE created_at < ${cutoff}))::int AS eligible,
             min(created_at) AS oldest,
             max(created_at) AS newest
      FROM webhook_deliveries
      GROUP BY status
      ORDER BY count(*) DESC`;
    const lastRun = await this.admin.platformWebhookCleanupRun.findFirst({
      where: { automatic: true },
      orderBy: { createdAt: 'desc' },
    });
    const times = (pick: 'oldest' | 'newest') => rows.map((r) => new Date(r[pick]).getTime());
    return {
      total: rows.reduce((sum, r) => sum + r.count, 0),
      eligibleForCleanup: rows.reduce((sum, r) => sum + r.eligible, 0),
      olderThanDays,
      cutoff: cutoff.toISOString(),
      oldestAt: rows.length ? new Date(Math.min(...times('oldest'))).toISOString() : null,
      newestAt: rows.length ? new Date(Math.max(...times('newest'))).toISOString() : null,
      byStatus: rows.map((r) => ({ status: r.status, count: r.count })),
      lastAutomaticRun: lastRun
        ? {
            at: lastRun.createdAt.toISOString(),
            retentionDays: lastRun.retentionDays,
            deleted: lastRun.deleted,
            durationMs: lastRun.durationMs,
            error: lastRun.errorMessage,
          }
        : null,
    };
  }
}

export interface WebhookCleanupStats {
  total: number;
  eligibleForCleanup: number;
  olderThanDays: number;
  cutoff: string;
  oldestAt: string | null;
  newestAt: string | null;
  byStatus: Array<{ status: string; count: number }>;
  lastAutomaticRun: {
    at: string;
    retentionDays: number;
    deleted: number;
    durationMs: number;
    error: string | null;
  } | null;
}

export type { DeliverJobData };

/** Revocado o en pausa no se reintenta nada: se diría que sí y no saldría. */
function assertCanRetry(hook: Webhook): void {
  if (!hook.isActive || hook.revokedAt) {
    throw new BadRequestException({
      code: 'webhook_inactive',
      message: 'El webhook está desactivado: actívalo antes de reintentar.',
    });
  }
  if (hook.pausedAt) {
    throw new BadRequestException({
      code: 'webhook_paused',
      message:
        'El webhook está en pausa. Envía una prueba: si sale bien se reactiva y podrás reintentar.',
    });
  }
}

function queueUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: 'queue_unavailable',
    message: 'No se ha podido poner en cola. Inténtalo en unos minutos.',
  });
}

/**
 * Rechaza al guardar una URL de webhook que apunte a infraestructura interna
 * (IP privada/loopback, nombre de contenedor sin dominio como `loki`, `.local`…).
 * El envío la vuelve a validar al conectar (DNS rebinding) — ver
 * `common/security/safe-http-post.ts`; esto solo da un error claro al tenant.
 */
function assertWebhookUrlAllowed(url: string): void {
  const check = checkOutboundUrlShape(url);
  if (!check.ok) {
    throw new BadRequestException({
      code: 'webhook_url_not_allowed',
      message: 'La URL del webhook debe apuntar a un servidor público de internet',
      details: { reason: check.reason },
    });
  }
}

/** Los avisos llevan nombres, emails e importes: no pueden viajar sin cifrar. */
function assertHttps(url: string): void {
  if (!url.toLowerCase().startsWith('https://')) {
    throw new BadRequestException({
      code: 'webhook_url_insecure',
      message: 'La dirección del webhook tiene que empezar por https://',
    });
  }
}
