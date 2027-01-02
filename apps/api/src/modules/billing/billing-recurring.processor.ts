import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Job } from 'bullmq';

import { queueConcurrency } from '../queues/concurrency';
import {
  JOB_BILLING_GENERATE_RECURRING,
  JOB_BILLING_INVOICE_PDF,
  QUEUE_BILLING,
} from '../queues/queues.module';

import { BillingJobsService, type GenerateRecurringJobData } from './billing-jobs.service';
import { InvoicePdfService } from './invoice-pdf.service';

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
@Processor(QUEUE_BILLING, { concurrency: queueConcurrency('BILLING_CONCURRENCY', 2) })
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

  /** Handler del worker BullMQ. */
  async process(
    job: Job<GenerateRecurringJobData | InvoicePdfRequestedPayload>,
  ): Promise<{ created: number }> {
    if (job.name === JOB_BILLING_INVOICE_PDF) {
      const data = job.data as InvoicePdfRequestedPayload;
      // Rehacerlo (pagada, devuelta…) o, si ya lo tiene, no repetirlo.
      if (data.refresh) await this.pdf.generate(data.tenantId, data.invoiceId);
      else await this.pdf.ensure(data.tenantId, data.invoiceId);
      return { created: 0 };
    }
    if (job.name !== JOB_BILLING_GENERATE_RECURRING) {
      this.logger.warn(`Job desconocido en ${QUEUE_BILLING}: ${job.name}`);
      return { created: 0 };
    }
    // Con contratos sin factura se reintenta (lo ya facturado se salta); en el
    // último intento se avisa al negocio y el trabajo queda fallido en
    // «Sistema y colas», para que también lo vea el super admin.
    const willRetry = job.attemptsMade + 1 < (job.opts.attempts ?? 1);
    const result = await this.jobs.processGenerateRecurring(job.data as GenerateRecurringJobData, {
      willRetry,
    });
    if (result.retry) {
      throw new Error(
        `Facturación recurrente: ${result.created} facturas creadas y ${result.failed.length} contratos sin factura (${result.failed
          .slice(0, 5)
          .map((f) => f.contractNumber)
          .join(', ')})`,
      );
    }
    return { created: result.created };
  }
}
