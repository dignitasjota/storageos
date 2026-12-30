import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';

import {
  parseRecoveryWorkerPlan,
  RECOVERY_BLOCKED_DELAY_MS,
  recoveryAllowsBillingJob,
} from '../../config/recovery-worker';
import {
  JOB_BILLING_GENERATE_RECURRING,
  JOB_BILLING_INVOICE_PDF,
  QUEUE_BILLING,
} from '../queues/queues.module';

import { BillingJobsService, type GenerateRecurringJobData } from './billing-jobs.service';
import { INVOICE_PDF_UNLINKED, InvoicePdfService } from './invoice-pdf.service';

import type { InvoicePdfRequestedPayload } from './invoices.service';

/**
 * Worker BullMQ + cron diario para la facturacion recurrente.
 *
 * Antes (Fase 4) los decoradores `@Processor` y `@Cron` vivian en
 * `BillingJobsService`. Sub-bloque 14A.1 los extrae aqui para poder
 * registrar SOLO este wrapper cuando `ENABLE_WORKERS_IN_API=true`
 * (dev/test o el proceso `apps/worker`) y mantener `BillingJobsService`
 * siempre disponible para que `InvoicesController.runRecurring` pueda
 * encolar jobs manuales en el API HTTP-only.
 *
 * La logica de negocio (encolado por tenant + procesamiento del job)
 * vive en `BillingJobsService`; aqui solo enrutamos.
 */
@Processor(QUEUE_BILLING)
export class BillingRecurringProcessor extends WorkerHost {
  private readonly logger = new Logger(BillingRecurringProcessor.name);

  constructor(
    private readonly jobs: BillingJobsService,
    private readonly pdf: InvoicePdfService,
  ) {
    super();
  }

  /**
   * Cron diario a las 02:00 UTC. Encola un job por tenant activo. En
   * dev se puede disparar manualmente con `POST /billing/jobs/run-recurring`
   * (delega en `BillingJobsService.enqueueForTenant`).
   */
  @Cron('0 2 * * *', { name: 'billing.generate-recurring.daily' })
  async dailyEnqueue(): Promise<void> {
    await this.jobs.dailyEnqueueAll();
  }

  /**
   * Aplaza un trabajo bloqueado por el modo recuperación SIN ejecutarlo.
   *
   * `moveToDelayed(ts, token)` lo devuelve a la cola de diferidos con la misma
   * identidad y datos. Con `skipAttempt` (la llamada que usa `moveToDelayed`)
   * no incrementa `attemptsMade`, así que no consume reintentos. Lanzar
   * `DelayedError` hace que el worker no lo marque como fallido ni como
   * completado. Al cabo de `RECOVERY_BLOCKED_DELAY_MS` vuelve a `wait` y, si el
   * modo sigue activo, se aplaza de nuevo: un ciclo lento, no continuo. Tras
   * desactivar el modo, `job.promote()` lo ejecuta de inmediato.
   */
  private async deferBlocked(
    job: Job<GenerateRecurringJobData | InvoicePdfRequestedPayload>,
    token: string | undefined,
  ): Promise<never> {
    if (!token) {
      // Invariante: el worker siempre pasa el token del lock. Sin él no se puede
      // mover el trabajo, así que se falla en vez de ejecutarlo.
      throw new Error(`recovery_blocked_without_lock_token:${job.name}`);
    }
    const until = Date.now() + RECOVERY_BLOCKED_DELAY_MS;
    await job.log(
      `Bloqueado por el modo recuperación (${job.name}); aplazado hasta ${new Date(until).toISOString()}`,
    );
    await job.moveToDelayed(until, token);
    this.logger.warn(
      `Trabajo ${job.name} (id ${job.id}) bloqueado por el modo recuperación; aplazado hasta ${new Date(until).toISOString()}`,
    );
    throw new DelayedError(`recovery_blocked:${job.name}`);
  }

  /**
   * Handler del worker BullMQ. En modo recuperación, un trabajo no autorizado
   * (todo salvo el PDF de factura) se aplaza sin ejecutarse: ver `deferBlocked`.
   */
  async process(
    job: Job<GenerateRecurringJobData | InvoicePdfRequestedPayload>,
    token?: string,
  ): Promise<{ created: number }> {
    if (!recoveryAllowsBillingJob(parseRecoveryWorkerPlan(), job.name)) {
      await this.deferBlocked(job, token);
    }
    if (job.name === JOB_BILLING_INVOICE_PDF) {
      const data = job.data as InvoicePdfRequestedPayload;
      // Rehacerlo (pagada, devuelta…) o, si ya lo tiene, no repetirlo.
      try {
        if (data.refresh) await this.pdf.generate(data.tenantId, data.invoiceId);
        else await this.pdf.ensure(data.tenantId, data.invoiceId);
      } catch (err) {
        // Hay un PDF sin vincular: reintentar no cambia nada. Queda en fallidos.
        const body = (err as { response?: { code?: string } }).response;
        if (body?.code === INVOICE_PDF_UNLINKED) {
          throw new UnrecoverableError(`${INVOICE_PDF_UNLINKED}: ${data.invoiceId}`);
        }
        throw err;
      }
      return { created: 0 };
    }
    if (job.name !== JOB_BILLING_GENERATE_RECURRING) {
      this.logger.warn(`Job desconocido en ${QUEUE_BILLING}: ${job.name}`);
      return { created: 0 };
    }
    return this.jobs.processGenerateRecurring(job.data as GenerateRecurringJobData);
  }
}
