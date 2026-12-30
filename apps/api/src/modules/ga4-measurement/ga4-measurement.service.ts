import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@storageos/database';
import {
  platformEventParams,
  refundValue,
  tenantEventPayload,
  type Ga4MpEvent,
  type ServerPaymentProvider,
} from '@storageos/shared';

import { CryptoService } from '../../common/crypto/crypto.service';
import {
  contractPurchase,
  ga4TransactionKey,
  isFirstContractPayment,
} from '../../common/ga4-purchase';
import {
  PLATFORM_GA4_MP_AAD,
  platformServerEventsActive,
  tenantServerConversionActive,
} from '../../common/ga4-server-conversion';
import { toCents } from '../../common/money';
import {
  PLATFORM_TENANT_REGISTERED,
  type PlatformTenantRegisteredEvent,
} from '../../common/platform-lead-events';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { TENANT_OWNER_VERIFIED } from '../auth/auth.service';
import {
  DOMAIN_EVENTS,
  type DomainEventPayload,
  type InvoiceRefundedPayload,
} from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { GA4_MP_CLIENT, Ga4MpClient } from './ga4-mp.client';

import type { Env } from '../../config/env.schema';

type Destination = 'tenant' | 'platform';

interface Credentials {
  measurementId: string;
  apiSecret: string;
}

/** Cobros que no son dinero (abonos, retenciones, la fianza aplicada). */
const NOT_MONEY = ['credit_note', 'withholding', 'deposit'] as const;

/** Intentos antes de dar un envío por fallido (5, 10, 20, 40 y 80 minutos entre ellos). */
export const GA4_MP_MAX_ATTEMPTS = 6;
const RETRY_BASE_MS = 5 * 60_000;
/** Un envío «en curso» más tiempo que esto se da por perdido y se reintenta. */
const STALE_SENDING_MS = 10 * 60_000;

/**
 * Conversiones medidas en el servidor (Measurement Protocol de GA4).
 *
 * - **Webs de los negocios**: el primer pago de una contratación hecha desde la
 *   web (reserva online o contrato firmado por enlace) con la analítica
 *   aceptada manda `purchase` a su GA4 (importe sin IVA ni fianza), por cualquier vía de pago (tarjeta,
 *   Bizum, Redsys, Stripe, GoCardless, transferencia o efectivo registrado),
 *   con `transaction_id` = huella HMAC de la contratación (no su id). Solo si el negocio tiene ID de
 *   medición, clave de Measurement Protocol y Web Premium.
 *   La devolución confirmada de ese pago manda `refund`.
 * - **trasteros.pro**: `sign_up` al darse de alta y `email_verified` al
 *   confirmar el correo (aunque sea en otro navegador), si la plataforma tiene
 *   su clave.
 *
 * Cada evento es una fila de `ga4_measurement_events` (única por destino,
 * evento y clave): crearla es la reserva atómica, así que nunca se manda dos
 * veces. Se intenta en el momento y, si falla, el reintento periódico lo
 * vuelve a probar. Sin datos personales.
 */
@Injectable()
export class Ga4MeasurementService {
  private readonly logger = new Logger(Ga4MeasurementService.name);
  /** Clave propia (derivada de la maestra) para el `transaction_id` que ve GA4. */
  private readonly transactionKey: Buffer;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    @Inject(GA4_MP_CLIENT) private readonly client: Ga4MpClient,
    config: ConfigService<Env, true>,
  ) {
    this.transactionKey = ga4TransactionKey(config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
  }

  // ---------------------------------------------------------------------------
  // Disparadores
  // ---------------------------------------------------------------------------

  /** Pago completo de una factura: si es el primero de una contratación de la web, a GA4. */
  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(payload: DomainEventPayload): Promise<void> {
    if (payload.entityType !== 'invoice') return;
    try {
      await this.queuePurchase(payload.tenantId, payload.entityId);
    } catch (err) {
      this.logger.warn(`[ga4-mp] pago ${payload.entityId}: ${String(err)}`);
    }
  }

  /** Devolución confirmada: `refund` de la compra que se mandó. */
  @OnEvent(DOMAIN_EVENTS.invoice_refunded, { async: true, promisify: true })
  async onInvoiceRefunded(payload: InvoiceRefundedPayload): Promise<void> {
    try {
      await this.queueRefund(payload);
    } catch (err) {
      this.logger.warn(`[ga4-mp] devolución ${payload.invoiceId}: ${String(err)}`);
    }
  }

  /** Alta desde trasteros.pro: `sign_up`. */
  @OnEvent(PLATFORM_TENANT_REGISTERED, { async: true, promisify: true })
  async onTenantRegistered(event: PlatformTenantRegisteredEvent): Promise<void> {
    if (event.source !== 'signup') return;
    try {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: event.tenantId },
        select: {
          signupGa4ClientId: true,
          signupGa4SessionId: true,
          subscription: { select: { plan: { select: { slug: true } } } },
        },
      });
      if (!tenant?.signupGa4ClientId) return;
      const plan = tenant.subscription?.plan.slug;
      await this.queue({
        destination: 'platform',
        tenantId: event.tenantId,
        dedupeKey: event.tenantId,
        clientId: tenant.signupGa4ClientId,
        sessionId: tenant.signupGa4SessionId,
        event: {
          name: 'sign_up',
          params: platformEventParams({
            name: 'sign_up',
            method: 'email',
            ...(plan ? { plan } : {}),
          }),
        },
      });
    } catch (err) {
      this.logger.warn(`[ga4-mp] alta ${event.tenantId}: ${String(err)}`);
    }
  }

  /** Correo del propietario confirmado: `email_verified`. */
  @OnEvent(TENANT_OWNER_VERIFIED, { async: true, promisify: true })
  async onOwnerVerified(event: { tenantId: string; source?: 'admin' }): Promise<void> {
    // Activado a mano desde el panel admin: no es una conversión del visitante.
    if (event.source === 'admin') return;
    try {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: event.tenantId },
        select: { signupGa4ClientId: true, signupGa4SessionId: true },
      });
      if (!tenant?.signupGa4ClientId) return;
      await this.queue({
        destination: 'platform',
        tenantId: event.tenantId,
        dedupeKey: event.tenantId,
        clientId: tenant.signupGa4ClientId,
        sessionId: tenant.signupGa4SessionId,
        event: { name: 'email_verified', params: platformEventParams({ name: 'email_verified' }) },
      });
    } catch (err) {
      this.logger.warn(`[ga4-mp] verificación ${event.tenantId}: ${String(err)}`);
    }
  }

  /**
   * `purchase` si la factura es el primer pago de una contratación con GA4
   * guardado (se reservó o firmó desde la web con la analítica aceptada).
   */
  async queuePurchase(tenantId: string, invoiceId: string): Promise<boolean> {
    const invoice = await this.admin.invoice.findFirst({
      where: {
        id: invoiceId,
        tenantId,
        kind: 'invoice',
        status: 'paid',
        deletedAt: null,
        contractId: { not: null },
      },
      select: { contract: { select: { ga4ClientId: true, ga4SessionId: true } } },
    });
    const contract = invoice?.contract;
    if (!contract?.ga4ClientId) return false;
    if (!(await this.tenantCredentials(tenantId))) return false;

    const payment = await this.admin.payment.findFirst({
      where: {
        tenantId,
        invoiceId,
        status: { in: ['succeeded', 'partially_refunded'] },
        amount: { gt: 0 },
        methodType: { notIn: [...NOT_MONEY] },
      },
      orderBy: { createdAt: 'desc' },
      select: { methodType: true, gateway: true },
    });
    const found = await contractPurchase(this.admin, this.transactionKey, {
      tenantId,
      invoiceId,
      payment: {
        methodType: payment?.methodType ?? null,
        provider: payment ? await this.providerOf(tenantId, invoiceId, payment) : 'none',
      },
    });
    if (!found) return false;
    // Contratación ya contada con el nombre anterior del evento.
    const legacy = await this.admin.ga4MeasurementEvent.count({
      where: { tenantId, eventName: 'payment_completed', dedupeKey: found.contractId },
    });
    if (legacy > 0) return false;
    return this.queue({
      destination: 'tenant',
      tenantId,
      dedupeKey: found.contractId,
      clientId: contract.ga4ClientId,
      sessionId: contract.ga4SessionId,
      event: { name: 'purchase', params: found.purchase },
    });
  }

  /**
   * `refund` de lo devuelto (sin IVA) si la factura es la de una compra ya
   * mandada. La clave lleva lo devuelto en total: dos devoluciones parciales
   * son dos eventos y el mismo aviso repetido, uno.
   */
  async queueRefund(args: InvoiceRefundedPayload): Promise<boolean> {
    const invoice = await this.admin.invoice.findFirst({
      where: {
        id: args.invoiceId,
        tenantId: args.tenantId,
        kind: 'invoice',
        contractId: { not: null },
      },
      select: { contractId: true, total: true, amountRefunded: true, paidAt: true },
    });
    if (!invoice?.contractId) return false;
    const sent = await this.admin.ga4MeasurementEvent.findFirst({
      where: {
        tenantId: args.tenantId,
        destination: 'tenant',
        eventName: 'purchase',
        dedupeKey: invoice.contractId,
        status: { in: ['sent', 'sending', 'pending'] },
      },
      select: { clientId: true, sessionId: true, params: true },
    });
    if (!sent) return false;
    const first = await isFirstContractPayment(this.admin, {
      tenantId: args.tenantId,
      contractId: invoice.contractId,
      invoiceId: args.invoiceId,
      paidAt: invoice.paidAt,
    });
    if (!first) return false;
    const purchase = sent.params as { transaction_id?: string; value?: number; currency?: string };
    const value = refundValue({
      refunded: args.amount,
      invoiceTotal: Number(invoice.total),
      purchaseValue: purchase.value ?? 0,
    });
    if (!purchase.transaction_id || value <= 0) return false;
    return this.queue({
      destination: 'tenant',
      tenantId: args.tenantId,
      dedupeKey: `${invoice.contractId}:${toCents(invoice.amountRefunded)}`,
      clientId: sent.clientId,
      sessionId: sent.sessionId,
      event: {
        name: 'refund',
        params: tenantEventPayload('refund', {
          transaction_id: purchase.transaction_id,
          value,
          currency: purchase.currency,
        }),
      },
    });
  }

  /** Pasarela del cobro. Redsys se registra como cobro «manual»: se mira su orden pagada. */
  private async providerOf(
    tenantId: string,
    invoiceId: string,
    payment: { methodType: string; gateway: string },
  ): Promise<ServerPaymentProvider> {
    if (payment.gateway === 'stripe' || payment.gateway === 'gocardless') return payment.gateway;
    if (payment.methodType === 'card' || payment.methodType === 'bizum') {
      const order = await this.admin.redsysOrder.findFirst({
        where: {
          tenantId,
          status: 'paid',
          OR: [{ invoiceId }, { extraInvoiceIds: { has: invoiceId } }],
        },
        select: { order: true },
      });
      if (order) return 'redsys';
    }
    return 'manual';
  }

  // ---------------------------------------------------------------------------
  // Cola y envío
  // ---------------------------------------------------------------------------

  /**
   * Reserva el envío (la fila única) y lo intenta ya, sin esperar a Google (la
   * respuesta de un alta o de un pago no se retrasa). false si ya existía.
   */
  private async queue(args: {
    destination: Destination;
    tenantId: string;
    dedupeKey: string;
    clientId: string;
    sessionId: string | null;
    event: Ga4MpEvent;
  }): Promise<boolean> {
    let id: string;
    try {
      const row = await this.admin.ga4MeasurementEvent.create({
        data: {
          destination: args.destination,
          tenantId: args.tenantId,
          eventName: args.event.name,
          dedupeKey: args.dedupeKey,
          clientId: args.clientId,
          sessionId: args.sessionId,
          params: args.event.params as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      id = row.id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return false;
      }
      throw err;
    }
    void this.dispatch(id).catch((err: unknown) =>
      this.logger.warn(`[ga4-mp] envío ${id}: ${String(err)}`),
    );
    return true;
  }

  /**
   * Manda un evento pendiente. Se reserva con un cambio de estado condicionado
   * (`pending` → `sending`): dos procesos no lo mandan a la vez. Devuelve el
   * estado en que queda.
   */
  async dispatch(id: string, now = new Date()): Promise<string | null> {
    // Recuperación: queda pendiente, sin gastar intentos.
    if (recoveryBlocksExternal()) return null;
    const claimed = await this.admin.ga4MeasurementEvent.updateMany({
      where: { id, status: 'pending', nextAttemptAt: { lte: now } },
      data: { status: 'sending', claimedAt: now },
    });
    if (claimed.count === 0) return null;
    const row = await this.admin.ga4MeasurementEvent.findUniqueOrThrow({ where: { id } });
    const creds =
      row.destination === 'platform'
        ? await this.platformCredentials()
        : row.tenantId
          ? await this.tenantCredentials(row.tenantId)
          : null;
    if (!creds) {
      // Se quitó la clave (o Web Premium) entre el pago y el envío.
      await this.admin.ga4MeasurementEvent.update({
        where: { id },
        data: {
          status: 'skipped',
          lastError: 'Sin clave de Measurement Protocol',
          claimedAt: null,
        },
      });
      return 'skipped';
    }
    const result = await this.client.send({
      measurementId: creds.measurementId,
      apiSecret: creds.apiSecret,
      clientId: row.clientId,
      sessionId: row.sessionId,
      event: { name: row.eventName, params: row.params as Ga4MpEvent['params'] },
    });
    const attempts = row.attempts + 1;
    if (result.ok) {
      await this.admin.ga4MeasurementEvent.update({
        where: { id },
        data: { status: 'sent', sentAt: new Date(), attempts, lastError: null, claimedAt: null },
      });
      return 'sent';
    }
    const failed = attempts >= GA4_MP_MAX_ATTEMPTS;
    await this.admin.ga4MeasurementEvent.update({
      where: { id },
      data: {
        status: failed ? 'failed' : 'pending',
        attempts,
        lastError: (result.error ?? 'Error').slice(0, 300),
        claimedAt: null,
        nextAttemptAt: new Date(now.getTime() + RETRY_BASE_MS * 2 ** (attempts - 1)),
      },
    });
    return failed ? 'failed' : 'pending';
  }

  /** Reintento periódico: lo pendiente que ya toca y lo que se quedó «en curso». */
  async retryDue(now = new Date()): Promise<number> {
    await this.admin.ga4MeasurementEvent.updateMany({
      where: { status: 'sending', claimedAt: { lt: new Date(now.getTime() - STALE_SENDING_MS) } },
      data: { status: 'pending', claimedAt: null },
    });
    const due = await this.admin.ga4MeasurementEvent.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      take: 100,
      select: { id: true },
    });
    let sent = 0;
    for (const { id } of due) {
      if ((await this.dispatch(id, now)) === 'sent') sent += 1;
    }
    return sent;
  }

  // ---------------------------------------------------------------------------
  // Claves
  // ---------------------------------------------------------------------------

  private async tenantCredentials(tenantId: string): Promise<Credentials | null> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        googleAnalyticsId: true,
        ga4ApiSecretEncrypted: true,
        webAnalyticsEnabled: true,
        webEcommerceEnabled: true,
        deletedAt: true,
      },
    });
    if (!tenant || tenant.deletedAt) return null;
    if (!(await tenantServerConversionActive(this.admin, tenant))) return null;
    const apiSecret = this.decrypt(tenant.ga4ApiSecretEncrypted, tenantId);
    return apiSecret && tenant.googleAnalyticsId
      ? { measurementId: tenant.googleAnalyticsId, apiSecret }
      : null;
  }

  private async platformCredentials(): Promise<Credentials | null> {
    const row = await this.admin.platformWebsite.findFirst({
      select: { seo: true, ga4ApiSecretEncrypted: true },
    });
    if (!platformServerEventsActive(row)) return null;
    const measurementId = String((row?.seo as { ga4MeasurementId?: string }).ga4MeasurementId);
    const apiSecret = this.decrypt(row?.ga4ApiSecretEncrypted ?? null, PLATFORM_GA4_MP_AAD);
    return apiSecret ? { measurementId, apiSecret } : null;
  }

  private decrypt(value: string | null, aad: string): string | null {
    if (!value) return null;
    try {
      return this.crypto.decryptString(value, aad);
    } catch {
      this.logger.warn('[ga4-mp] no se pudo descifrar la clave de Measurement Protocol');
      return null;
    }
  }
}
