import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@storageos/database';

import { literalStartsWith } from '../../../common/insensitive-match';
import { EVENT_PROCESSING_MS } from '../../../common/webhook-dedup';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';

const RETENTION_DAYS = 30;
/** Un adeudo se puede devolver semanas después: hasta cuándo se busca su pago. */
const UNIDENTIFIED_DAYS = 90;

/**
 * Dedup de eventos GoCardless entrantes (mismo patrón que `StripeEventsService`,
 * pero por negocio: cada uno firma sus avisos con su propio secreto, así que el
 * id de un evento solo vale para repetidos del mismo negocio).
 *
 * GoCardless reentrega el LOTE completo si el endpoint no responde 2xx a algún
 * evento, y puede entregar desordenado: sin dedup, un `confirmed` repetido
 * sumaba dos veces al `amountPaid`. `markProcessed` inserta `(tenant, event.id)`
 * ANTES de procesar; la PK convierte el duplicado en P2002 → `false`
 * (descartar). `release` borra la fila si el procesamiento falla, para que el
 * reintento entre, y `markCompleted` la da por hecha; una fila sin terminar
 * (proceso apagado a medias) deja pasar el reintento pasado un rato.
 *
 * `processed_gocardless_events` (global, sin tenant) solo se lee: guarda los
 * avisos anteriores a la separación por negocio y la limpieza la vacía.
 */
@Injectable()
export class GoCardlessEventsService {
  private readonly logger = new Logger(GoCardlessEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
  ) {}

  /** ¿El cobro del aviso es de este negocio? Los ajenos no se anotan. */
  async ownsPayment(tenantId: string, gatewayPaymentId: string): Promise<boolean> {
    const payment = await this.prisma.withTenant(
      (tx) =>
        tx.payment.findFirst({
          where: { tenantId, gateway: 'gocardless', gatewayPaymentId },
          select: { id: true },
        }),
      tenantId,
    );
    return payment !== null;
  }

  /** ¿Hay algún cobro reciente de GoCardless del que no se conozca el id? */
  async hasUnidentifiedPayment(tenantId: string): Promise<boolean> {
    const count = await this.prisma.withTenant(
      (tx) =>
        tx.payment.count({
          where: {
            tenantId,
            gateway: 'gocardless',
            OR: [{ gatewayPaymentId: null }, { gatewayPaymentId: literalStartsWith('gc_failed_') }],
            createdAt: { gte: new Date(Date.now() - UNIDENTIFIED_DAYS * 24 * 60 * 60 * 1000) },
          },
        }),
      tenantId,
    );
    return count > 0;
  }

  /** Devuelve `false` si el evento ya se procesó (duplicado → descartar). */
  async markProcessed(tenantId: string, eventId: string, eventType: string): Promise<boolean> {
    const previous = await this.admin.processedGoCardlessEvent.findUnique({
      where: { id: eventId },
      select: { receivedAt: true, completedAt: true },
    });
    if (previous) {
      if (previous.completedAt) return false;
      if (previous.receivedAt >= this.staleBefore()) this.inProgress();
    }
    try {
      await this.prisma.withTenant(
        (tx) => tx.goCardlessTenantEvent.create({ data: { tenantId, eventId, eventType } }),
        tenantId,
      );
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return this.retake(tenantId, eventId);
      }
      throw err;
    }
  }

  /** Un repetido: ¿ya está hecho, se está haciendo o se quedó a medias? */
  private async retake(tenantId: string, eventId: string): Promise<boolean> {
    const { count } = await this.prisma.withTenant(
      (tx) =>
        tx.goCardlessTenantEvent.updateMany({
          where: {
            tenantId,
            eventId,
            completedAt: null,
            receivedAt: { lt: this.staleBefore() },
          },
          data: { receivedAt: new Date() },
        }),
      tenantId,
    );
    if (count > 0) {
      this.logger.warn(`Evento GoCardless ${eventId} se quedó a medias: se procesa otra vez`);
      return true;
    }
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.goCardlessTenantEvent.findUnique({
          where: { tenantId_eventId: { tenantId, eventId } },
          select: { completedAt: true },
        }),
      tenantId,
    );
    if (row && !row.completedAt) this.inProgress();
    return false;
  }

  async markCompleted(tenantId: string, eventId: string): Promise<void> {
    await this.prisma.withTenant(
      (tx) =>
        tx.goCardlessTenantEvent.updateMany({
          where: { tenantId, eventId },
          data: { completedAt: new Date() },
        }),
      tenantId,
    );
  }

  /** Libera el evento tras un fallo para que el reintento no se descarte. */
  async release(tenantId: string, eventId: string): Promise<void> {
    await this.prisma.withTenant(
      (tx) => tx.goCardlessTenantEvent.deleteMany({ where: { tenantId, eventId } }),
      tenantId,
    );
  }

  /** Borra registros > 30 días (GoCardless deja de reintentar mucho antes). */
  async cleanupOldEvents(): Promise<number> {
    const where = {
      receivedAt: { lt: new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000) },
    };
    const own = await this.admin.goCardlessTenantEvent.deleteMany({ where });
    const previous = await this.admin.processedGoCardlessEvent.deleteMany({ where });
    const count = own.count + previous.count;
    if (count > 0) {
      this.logger.log(`Limpiados ${count} eventos de GoCardless > ${RETENTION_DAYS}d`);
    }
    return count;
  }

  private staleBefore(): Date {
    return new Date(Date.now() - EVENT_PROCESSING_MS);
  }

  private inProgress(): never {
    throw new ConflictException({
      code: 'event_in_progress',
      message: 'Este aviso se está procesando.',
    });
  }
}
