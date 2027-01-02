import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Job } from 'bullmq';

import { claimDailyCronRun, releaseDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { queueConcurrency } from '../queues/concurrency';
import { jobExpired } from '../queues/job-expiry';
import { QUEUE_DUNNING } from '../queues/queues.module';

import {
  DunningService,
  type ExecuteActionJobData,
  type ProcessInvoiceJobData,
} from './dunning.service';

/**
 * Wrapper que aloja el `@Processor` BullMQ y el `@Cron` diario del modulo
 * de dunning. Toda la logica vive en `DunningService`; este wrapper solo
 * enruta los disparos.
 *
 * Sub-bloque 14A.1: se registra (junto con `DunningService`) solo cuando
 * `ENABLE_WORKERS_IN_API=true`. En produccion el API no lo monta y el
 * proceso `apps/worker` se encarga del cron + procesado.
 */
@Processor(QUEUE_DUNNING, { concurrency: queueConcurrency('DUNNING_CONCURRENCY', 3) })
export class DunningProcessor extends WorkerHost {
  private readonly logger = new Logger(DunningProcessor.name);

  constructor(
    private readonly dunning: DunningService,
    private readonly admin: PrismaAdminService,
  ) {
    super();
  }

  /**
   * Cron diario 06:00 UTC. `claimDailyCronRun` asegura que solo una réplica
   * del worker lo ejecute: `dailyTick` marca `overdue` + encola un job y
   * emite un evento de dominio POR FACTURA sin condicionar el UPDATE al
   * estado anterior — si dos réplicas corrieran a la vez, ambas verían las
   * mismas facturas recién vencidas y duplicarían el job/evento por cada
   * una (recordatorios y webhooks `invoice.overdue` dobles).
   */
  @Cron('0 6 * * *', { name: 'dunning.daily' })
  async dailyTick(): Promise<void> {
    if (!(await claimDailyCronRun(this.admin, 'dunning.daily'))) return;
    try {
      await this.dunning.dailyTick();
    } catch (err) {
      // Sin soltarla, el reintento del trabajo no haría nada y el día se perdería.
      await releaseDailyCronRun(this.admin, 'dunning.daily');
      throw err;
    }
  }

  async process(job: Job<ProcessInvoiceJobData | ExecuteActionJobData>): Promise<{ ok: boolean }> {
    // Un recordatorio atascado no se ejecuta tarde: la acción sigue programada
    // y el repaso diario la vuelve a encolar si todavía toca.
    if (jobExpired(QUEUE_DUNNING, job)) {
      this.logger.warn(`[dunning] trabajo ${job.id ?? '?'} caducado: no se ejecuta`);
      return { ok: false };
    }
    return this.dunning.handleJob(job.name, job.data);
  }
}
