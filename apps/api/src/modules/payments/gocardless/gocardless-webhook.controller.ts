import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  VERSION_NEUTRAL,
} from '@nestjs/common';

import { Public } from '../../../common/decorators/public.decorator';
import { ThrottleWebhook } from '../../../common/decorators/throttle-presets';
import { PaymentsService, paymentIdsFromMetadata } from '../payments.service';

import { GoCardlessChargeService } from './gocardless-charge.service';
import { verifyGoCardlessSignature } from './gocardless-client';
import { GoCardlessEventsService } from './gocardless-events.service';
import { GoCardlessSettingsService } from './gocardless-settings.service';

import type { Request } from 'express';

interface GoCardlessWebhookEvent {
  id?: string;
  resource_type?: string;
  action?: string;
  links?: { payment?: string; mandate?: string; refund?: string };
}

/**
 * Webhook público de GoCardless. La URL lleva el `:tenantId` porque GoCardless
 * no incluye el tenant en el payload y cada tenant tiene su propio webhook
 * secret: cada uno configura en su dashboard la URL
 * `/webhooks/gocardless/<su-tenant-id>`. Necesita el raw body para verificar la
 * firma (`Webhook-Signature`); se registra `express.raw` en `main.ts`.
 *
 * Fase 1: recepción + verificación de firma. El despacho de eventos (mandates /
 * payments → PaymentsService) llega con el cobro por GoCardless (fase posterior).
 */
@Controller({ path: 'webhooks', version: VERSION_NEUTRAL })
export class GoCardlessWebhookController {
  private readonly logger = new Logger(GoCardlessWebhookController.name);

  constructor(
    private readonly settings: GoCardlessSettingsService,
    private readonly payments: PaymentsService,
    private readonly events: GoCardlessEventsService,
    private readonly charges: GoCardlessChargeService,
  ) {}

  @Public()
  @Post('gocardless/:tenantId')
  @ThrottleWebhook()
  @HttpCode(HttpStatus.OK)
  async handle(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Req() req: Request,
  ): Promise<{ received: true }> {
    const signature = req.header('webhook-signature');
    const rawBody = (req as unknown as { body: Buffer }).body;
    if (!Buffer.isBuffer(rawBody)) {
      throw new BadRequestException('Raw body no disponible; configurar middleware');
    }

    const resolved = await this.settings.getResolved(tenantId);
    if (!resolved?.webhookSecret) {
      // Tenant desconocido o sin webhook secret configurado.
      throw new BadRequestException('Webhook de GoCardless no configurado');
    }
    if (!verifyGoCardlessSignature(rawBody, signature, resolved.webhookSecret)) {
      this.logger.warn(`Firma de GoCardless inválida (tenant ${tenantId})`);
      throw new BadRequestException('Firma inválida');
    }

    const events =
      (JSON.parse(rawBody.toString('utf8')) as { events?: GoCardlessWebhookEvent[] }).events ?? [];
    this.logger.log(
      `Webhook GoCardless verificado (tenant ${tenantId}): ${events.length} evento(s)`,
    );

    // Avisos que no se han podido atender: se responde con error al final (los
    // demás quedan hechos) para que GoCardless los reenvíe.
    let pending: unknown = null;
    for (const ev of events) {
      // Mandatos y devoluciones: repetir su aviso no cambia nada (la baja es
      // idempotente y el aviso de la devolución no se duplica).
      if (ev.resource_type === 'mandates') {
        const mandateId = ev.links?.mandate;
        if (mandateId && ['cancelled', 'failed', 'expired'].includes(ev.action ?? '')) {
          await this.payments.retireGoCardlessMandate(tenantId, mandateId);
        }
        continue;
      }
      if (ev.resource_type === 'refunds') {
        const refundId = ev.links?.refund;
        if (refundId && ['failed', 'funds_returned'].includes(ev.action ?? '')) {
          await this.payments.noticeRefundFailed({ tenantId, gatewayRefundId: refundId });
        }
        continue;
      }
      if (ev.resource_type !== 'payments') continue;
      const paymentId = ev.links?.payment;
      if (!paymentId) continue;
      // Un cobro que no es de este negocio no se procesa ni se anota.
      if (!(await this.events.ownsPayment(tenantId, paymentId))) {
        let recovered = false;
        try {
          recovered = await this.recover(tenantId, paymentId);
        } catch (err) {
          pending = err;
          continue;
        }
        if (!recovered) {
          this.logger.warn(`Cobro GoCardless desconocido ${paymentId} (tenant ${tenantId})`);
          continue;
        }
      }
      // Dedup: GoCardless reentrega el lote completo y puede desordenar. Si el
      // evento ya se procesó, se descarta (evita el doble conteo de amountPaid).
      // Los eventos sin `id` (no debería ocurrir) se procesan sin dedup.
      if (ev.id) {
        const fresh = await this.events.markProcessed(tenantId, ev.id, ev.action ?? 'unknown');
        if (!fresh) {
          this.logger.log(`Evento GoCardless duplicado ${ev.id} descartado (tenant ${tenantId})`);
          continue;
        }
      }
      try {
        if (ev.action === 'confirmed' || ev.action === 'paid_out') {
          // El cobro se ha hecho efectivo → marca la factura pagada (idempotente).
          await this.payments.syncGoCardlessCollected({ tenantId, gatewayPaymentId: paymentId });
        } else if (
          ev.action === 'failed' ||
          ev.action === 'cancelled' ||
          ev.action === 'customer_approval_denied'
        ) {
          await this.payments.syncFromWebhook({
            tenantId,
            gatewayPaymentId: paymentId,
            newStatus: 'failed',
            failureReason: `gocardless:${ev.action}`,
          });
          // Fallo tardío (después de confirmarse): el cobro ya contaba como
          // pagado y `syncFromWebhook` no toca un pago cobrado → se revierte
          // como una devolución (solo actúa sobre pagos cobrados).
          if (ev.action === 'failed') {
            await this.payments.syncDisputeFromWebhook({
              tenantId,
              gatewayPaymentId: paymentId,
              reason: 'late_failure',
            });
          }
        } else if (ev.action === 'charged_back' || ev.action === 'late_failure_settled') {
          // Devolución SEPA de un cobro confirmado (aunque ese aviso aún no haya
          // llegado): revierte el payment
          // `succeeded` → `failed`, resta el `amountPaid` y devuelve la factura a
          // `overdue`/`issued` (idempotente; reusa el mismo flujo que los disputes
          // de Stripe).
          await this.payments.syncDisputeFromWebhook({
            tenantId,
            gatewayPaymentId: paymentId,
            reason: ev.action,
          });
        }
      } catch (err) {
        // Si el procesamiento falla, liberamos el evento para que el reintento
        // de GoCardless (mismo id) no se descarte como duplicado.
        if (ev.id) await this.events.release(tenantId, ev.id);
        throw err;
      }
      if (ev.id) await this.events.markCompleted(tenantId, ev.id);
    }
    if (pending) throw pending;
    return { received: true };
  }

  /**
   * El aviso habla de un cobro cuyo id no tenemos: si se perdió la respuesta al
   * crearlo, los metadatos dicen qué pago nuestro es. Lanza si GoCardless no
   * responde.
   */
  private async recover(tenantId: string, gatewayPaymentId: string): Promise<boolean> {
    // Sin ningún pago nuestro sin identificar no hace falta preguntar.
    if (!(await this.events.hasUnidentifiedPayment(tenantId))) return false;
    const found = await this.charges.findCharge({ tenantId, gatewayPaymentId });
    if (!found || found.metadata.tenantId !== tenantId) return false;
    const [paymentId] = paymentIdsFromMetadata(found.metadata);
    if (!paymentId) return false;
    const adopted = await this.payments.adoptGoCardlessPayment({
      tenantId,
      paymentId,
      gatewayPaymentId,
    });
    if (adopted) {
      this.logger.warn(`Cobro GoCardless ${gatewayPaymentId} recuperado por sus metadatos`);
    }
    return adopted;
  }
}
