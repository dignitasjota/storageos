import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';

import {
  safePostJson,
  UnsafeDestinationError,
  type SafePostResult,
} from '../../common/security/safe-http-post';
import { JOB_WEBHOOK_DELIVER, QUEUE_WEBHOOKS } from '../queues/queues.module';

import { SlowDestinationGate } from './slow-destination-gate';
import { WEBHOOK_CONCURRENCY, WEBHOOK_MAX_ATTEMPTS, webhookRetryDelay } from './webhook-limits';
import {
  buildWebhookSignature,
  isErasedPayload,
  WebhooksService,
  type DeliverJobData,
} from './webhooks.service';

const REQUEST_TIMEOUT_MS = 10_000;
/** Cuánto espera un envío que no ha encontrado hueco hacia un destino lento. */
const SLOW_RETRY_MS = 30_000;

/**
 * Worker BullMQ que entrega un `WebhookDelivery` haciendo POST a la URL
 * configurada por el tenant. Si el endpoint responde 2xx, marca el
 * delivery como `success`. Si responde 4xx/5xx, timeout o error de red,
 * incrementa `attempts` y deja que BullMQ programe el siguiente intento
 * (repartidos en 24 h). Tras el último intento marca `failed` y no reintenta.
 * Un webhook en pausa solo recibe las pruebas.
 * Una redirección o un 410 son definitivos: reintentar no los arregla.
 * Un webhook desactivado o borrado no recibe nada: el envío queda `failed`.
 */
@Processor(QUEUE_WEBHOOKS, {
  concurrency: WEBHOOK_CONCURRENCY,
  settings: { backoffStrategy: (attemptsMade: number) => webhookRetryDelay(attemptsMade) },
})
export class WebhooksProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhooksProcessor.name);
  private readonly gate = new SlowDestinationGate();

  constructor(private readonly service: WebhooksService) {
    super();
  }

  async process(job: Job<DeliverJobData>, token?: string): Promise<void> {
    if (job.name !== JOB_WEBHOOK_DELIVER) {
      this.logger.warn(`Job desconocido en ${QUEUE_WEBHOOKS}: ${job.name}`);
      return;
    }
    const { deliveryId } = job.data;
    // attemptsMade incluye el intento actual una vez completado el handler;
    // para los markers usamos el "intento numero N" 1-based.
    const attemptNumber = (job.attemptsMade ?? 0) + 1;
    // Los trabajos encolados antes de un cambio de política conservan la suya.
    const maxAttempts = job.opts?.attempts ?? WEBHOOK_MAX_ATTEMPTS;
    const isLastAttempt = attemptNumber >= maxAttempts;

    const row = await this.service.findDeliveryForProcessing(deliveryId);
    if (!row) {
      this.logger.warn(`Delivery ${deliveryId} no encontrado, skip`);
      return;
    }
    if (row.status === 'success') {
      return;
    }
    const tenant = row.webhook.tenant;
    const notSent =
      !row.webhook.isActive || row.webhook.revokedAt
        ? 'No se ha enviado: el webhook está desactivado o borrado.'
        : tenant.deletedAt || tenant.status === 'cancelled'
          ? 'No se ha enviado: la cuenta está dada de baja.'
          : isErasedPayload(row.payload)
            ? 'No se ha enviado: sus datos se borraron a petición de la persona.'
            : row.webhook.pausedAt && (row.payload as { test?: unknown } | null)?.test !== true
              ? 'No se ha enviado: el webhook está en pausa porque fallaba siempre. Reintenta cuando lo reactives.'
              : null;
    if (notSent) {
      await this.service.markDeliveryAttempt({
        deliveryId,
        statusCode: null,
        errorMessage: notSent,
        attempts: row.attempts,
        isFinal: true,
      });
      return;
    }

    const release = this.gate.enter(row.webhookId, Date.now(), row.webhook.tenantId);
    if (!release) {
      // El destino va lento y ya ocupa su parte: este envío espera sin gastar intento.
      const jitter = Math.floor(Math.random() * 10_000);
      await job.moveToDelayed(Date.now() + SLOW_RETRY_MS + jitter, token);
      throw new DelayedError();
    }
    try {
      await this.deliver(row, attemptNumber, isLastAttempt);
    } finally {
      release();
    }
  }

  private async deliver(
    row: NonNullable<Awaited<ReturnType<WebhooksService['findDeliveryForProcessing']>>>,
    attemptNumber: number,
    isLastAttempt: boolean,
  ): Promise<void> {
    const deliveryId = row.id;
    let signatureHeader: string;
    let body: string;
    let previousHeader: string | null = null;
    try {
      const secret = this.service.decryptWebhookSecret(row.webhook.secret, row.webhook.tenantId);
      // Recalcular la firma sobre el body que vamos a enviar AHORA. El
      // payload original viaja como JSONB y Postgres puede reordenar las
      // claves, por lo que `row.signature` calculado en dispatch puede ya no
      // coincidir con `JSON.stringify(row.payload)` actual. Para que el
      // receptor pueda validar el HMAC, firmamos lo que efectivamente
      // ponemos en el body de la peticion.
      const signed = buildWebhookSignature({ secret, payload: row.payload });
      signatureHeader = signed.header;
      body = signed.body;
      const { previousSecret, previousSecretExpiresAt } = row.webhook;
      if (previousSecret && previousSecretExpiresAt && previousSecretExpiresAt > new Date()) {
        previousHeader = buildWebhookSignature({
          secret: this.service.decryptWebhookSecret(previousSecret, row.webhook.tenantId),
          payload: row.payload,
          timestamp: signed.timestamp,
        }).header;
      }
    } catch (err) {
      // Sin secreto legible no hay nada que reintentar: que no se quede «pendiente».
      this.logger.error(`[webhooks] delivery ${deliveryId} sin firmar: ${(err as Error).message}`);
      await this.service.markDeliveryAttempt({
        deliveryId,
        statusCode: null,
        errorMessage: 'No se ha podido firmar el envío: renueva el secreto del webhook.',
        attempts: attemptNumber,
        isFinal: true,
      });
      return;
    }

    let res: SafePostResult;
    const startedAt = Date.now();
    try {
      // Envío blindado contra SSRF (IP resuelta validada al conectar, sin
      // redirecciones): la URL la controla el tenant — ver `safe-http-post.ts`.
      res = await safePostJson({
        url: row.webhook.url,
        headers: {
          'Content-Type': 'application/json',
          'X-Storageos-Signature': signatureHeader,
          ...(previousHeader ? { 'X-Storageos-Signature-Previous': previousHeader } : {}),
          'X-Storageos-Event': row.eventType,
          'X-Storageos-Delivery': row.id,
        },
        body,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      this.gate.report(row.webhookId, Date.now() - startedAt);
    } catch (err) {
      this.gate.report(row.webhookId, Date.now() - startedAt);
      const unsafe = err instanceof UnsafeDestinationError;
      const msg = unsafe
        ? `Destino no permitido (${err.reason}): la URL debe resolver a una IP pública`
        : err instanceof Error
          ? err.message
          : String(err);
      if (unsafe) {
        this.logger.warn(`[webhooks] delivery ${deliveryId} bloqueado: ${err.message}`);
      }
      // Un destino no permitido no se arregla reintentando: final ya.
      const isFinal = unsafe || isLastAttempt;
      await this.service.markDeliveryAttempt({
        deliveryId,
        statusCode: null,
        errorMessage: msg,
        attempts: attemptNumber,
        isFinal,
        signature: signatureHeader,
        destinationFailed: true,
      });
      if (!isFinal) throw err;
      return;
    }
    const text = res.text;
    if (res.status >= 200 && res.status < 300) {
      await this.service.markDeliverySuccess({
        deliveryId,
        statusCode: res.status,
        responseBody: text,
        attempts: attemptNumber,
        signature: signatureHeader,
      });
      return;
    }
    const redirect = res.status >= 300 && res.status < 400;
    const isFinal = redirect || res.status === 410 || isLastAttempt;
    const errorMessage = redirect
      ? `HTTP ${res.status}: la dirección redirige${res.location ? ` a ${res.location.slice(0, 300)}` : ''}. No seguimos redirecciones: cambia la dirección del webhook.`
      : `HTTP ${res.status}: ${text.slice(0, 200)}`;
    await this.service.markDeliveryAttempt({
      deliveryId,
      statusCode: res.status,
      errorMessage,
      attempts: attemptNumber,
      isFinal,
      signature: signatureHeader,
      destinationFailed: true,
    });
    if (!isFinal) {
      // Throw para que BullMQ programe el siguiente intento. La fila ya quedo persistida con status='pending' y
      // el attemptNumber actual.
      throw new Error(`HTTP ${res.status}`);
    }
  }
}
