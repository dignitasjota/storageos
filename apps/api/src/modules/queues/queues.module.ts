import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';

import { TracedQueue, TracedWorker } from '../../common/logging/traced-bull';
import { isRecoveryMode } from '../../common/recovery/recovery-mode';
import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { CronMonitorModule } from '../cron-monitor/cron-monitor.module';

import {
  QUEUE_AUTOMATIONS,
  QUEUE_BILLING,
  QUEUE_COMMUNICATIONS,
  QUEUE_DUNNING,
  QUEUE_EMAIL,
  QUEUE_PAYMENTS,
  QUEUE_REPORTS,
  QUEUE_SEO,
  QUEUE_SEO_CRAWL,
  QUEUE_SEO_PAGESPEED,
  QUEUE_SEO_SISTRIX,
  QUEUE_TELEGRAM,
  QUEUE_VERIFACTU,
  QUEUE_WEBHOOKS,
  externalQueue,
} from './queue-names';
import { RedisMemoryCron } from './redis-memory.cron';
import { WorkersHeartbeatCron } from './workers-heartbeat.cron';

import type { Env } from '../../config/env.schema';

/**
 * Identificadores de las colas BullMQ. Viven en `queue-names.ts` (sin
 * imports) para que los providers registrados en este modulo puedan
 * usarlos sin ciclo; se re-exportan aqui para el resto del codigo.
 */
export {
  QUEUE_AUTOMATIONS,
  QUEUE_BILLING,
  QUEUE_COMMUNICATIONS,
  QUEUE_DUNNING,
  QUEUE_EMAIL,
  QUEUE_PAYMENTS,
  QUEUE_REPORTS,
  QUEUE_SEO,
  QUEUE_SEO_CRAWL,
  QUEUE_SEO_PAGESPEED,
  QUEUE_SEO_SISTRIX,
  QUEUE_TELEGRAM,
  QUEUE_VERIFACTU,
  QUEUE_WEBHOOKS,
  JOB_SEO_GSC_SYNC,
  JOB_SEO_OPPORTUNITIES,
  JOB_SEO_SISTRIX_SYNC,
} from './queue-names';

/**
 * Tipos de job conocidos por cada cola. Compartidos entre producer y
 * worker para garantizar consistencia.
 */
export const JOB_BILLING_GENERATE_RECURRING = 'generate-recurring';
/** PDF de una factura emitida (lo genera el worker). */
export const JOB_BILLING_INVOICE_PDF = 'invoice-pdf';
export const JOB_DUNNING_PROCESS_INVOICE = 'process-invoice';
export const JOB_DUNNING_EXECUTE_ACTION = 'execute-action';
export const JOB_PAYMENTS_SYNC = 'sync';
export const JOB_PAYMENTS_AUTO_CHARGE = 'auto-charge';
export const JOB_VERIFACTU_SEND = 'send-to-aeat';
export const JOB_COMMUNICATIONS_DISPATCH = 'dispatch';
export const JOB_AUTOMATIONS_RUN = 'run';
export const JOB_REPORTS_GENERATE = 'generate';
export const JOB_WEBHOOK_DELIVER = 'deliver';

// El identificador de petición viaja con cada trabajo hasta quien lo ejecuta.
BullModule.queueClass = TracedQueue;
BullModule.workerClass = TracedWorker;

/**
 * Modulo global que registra Redis + las colas BullMQ + el scheduler.
 *
 * Fase 4: worker en el mismo proceso NestJS (sin `apps/worker` separado).
 * Cualquier handler `@Processor` registrado en algun modulo se conecta a
 * la misma instancia de Redis y consume los jobs encolados.
 *
 * Fase 8 (futuro): se extrae a `apps/worker` con su propio `main.ts`.
 * Cambio trivial: importar `QueuesModule` desde alli con el `ScheduleModule`
 * apagado en la API.
 */
@Global()
@Module({
  imports: [
    ScheduleModule.forRoot(),
    // Registra cada ejecución de las tareas programadas (panel del super admin).
    CronMonitorModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      // En modo recuperación no se crea ningún worker: lo encolado espera.
      extraOptions: { manualRegistration: isRecoveryMode() },
      useFactory: (config: ConfigService<Env, true>) => ({
        connection: {
          host: config.get('REDIS_HOST', { infer: true }),
          port: config.get('REDIS_PORT', { infer: true }),
          ...(config.get('REDIS_PASSWORD', { infer: true })
            ? { password: config.get('REDIS_PASSWORD', { infer: true }) }
            : {}),
          db: config.get('REDIS_DB', { infer: true }),
        },
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: { count: 1000, age: 7 * 24 * 60 * 60 },
          removeOnFail: { count: 5000, age: 30 * 24 * 60 * 60 },
        },
      }),
    }),
    BullModule.registerQueue(
      { name: QUEUE_BILLING },
      { name: QUEUE_DUNNING },
      { name: QUEUE_PAYMENTS },
      { name: QUEUE_VERIFACTU },
      externalQueue(QUEUE_EMAIL),
      externalQueue(QUEUE_COMMUNICATIONS),
      externalQueue(QUEUE_AUTOMATIONS),
      { name: QUEUE_REPORTS },
      { name: QUEUE_WEBHOOKS },
      { name: QUEUE_SEO },
      { name: QUEUE_SEO_SISTRIX },
      { name: QUEUE_SEO_CRAWL },
      { name: QUEUE_SEO_PAGESPEED },
      { name: QUEUE_TELEGRAM },
    ),
  ],
  // Heartbeat de los workers: lo escribe el proceso que los ejecuta (el
  // worker en prod, el API en dev/test). QueuesModule esta en el grafo DI
  // de AMBOS procesos, por eso vive aqui y no en HealthModule (HTTP-only).
  providers: [...(WORKERS_ENABLED_IN_API ? [WorkersHeartbeatCron, RedisMemoryCron] : [])],
  exports: [BullModule],
})
export class QueuesModule {}
