// IMPORTANTE Sub-bloque 14A.1: forzamos `ENABLE_WORKERS_IN_API='true'`
// ANTES de cualquier import. `apps/worker` reusa los modulos del API
// (que comparten `.env.prod` con `ENABLE_WORKERS_IN_API=false` para el
// proceso `api`), pero el worker siempre debe registrar los Processors
// y los Crons. La constante `WORKERS_ENABLED_IN_API` se evalua en el
// momento de cargar `config/workers-enabled.ts` mediante el primer
// import, asi que este override DEBE ir en primera linea.
process.env.ENABLE_WORKERS_IN_API = 'true';
// Identifica el proceso en el registro de tareas programadas (panel admin).
process.env.APP_PROCESS = 'worker';

// Sentry: tras el override de env (es solo lectura de process.env) y antes
// de cargar cualquier modulo, para que la instrumentacion parchee primero.
import './instrument';

import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { recoveryReadOnlyEnabled } from '../../api/src/common/http/recovery-mode';
import { parseRecoveryWorkerPlan } from '../../api/src/config/recovery-worker';
import { installRecoveryWorkerGate } from '../../api/src/modules/queues/recovery-job-gate';
import { applyRecoveryBeforeStart } from '../../api/src/modules/queues/recovery-queue-control';
import { startRecoveryWatchdog } from '../../api/src/modules/queues/recovery-watchdog';

import { startWatchdog } from './watchdog';
import { WorkerModule } from './worker.module';

/**
 * Entry point del worker TrasterOS.
 *
 * Arranca un NestJS application context (sin HTTP server) que carga los
 * modulos con `@Processor` BullMQ y `@Cron`. Los controllers que arrastren
 * los modulos importados se registran en el contenedor DI pero, al no
 * existir router HTTP, nunca son invocados.
 *
 * Manejo de senales:
 * - `SIGTERM` y `SIGINT` cierran el contexto NestJS de forma ordenada
 *   (`app.close()`), lo que detiene los workers BullMQ esperando a que
 *   terminen los jobs en curso. Necesario para deploys con downtime cero.
 */
async function bootstrap(): Promise<void> {
  // Solo lectura sin el modo del worker: las colas correrían con las salidas
  // bloqueadas y gastarían los reintentos. No se arranca.
  if (recoveryReadOnlyEnabled() && !parseRecoveryWorkerPlan().active) {
    console.error(
      '[recovery] RECOVERY_READ_ONLY en el worker exige RECOVERY_WORKER_MODE=true; no se arranca.',
    );
    process.exit(1);
  }
  // Modo recuperación: las pausas de colas se escriben en Redis ANTES de crear
  // ningún Worker de BullMQ (los Worker se crean en onModuleInit). Si no se
  // pueden aplicar, el proceso no arranca y no procesa nada. En modo normal
  // solo deshace las pausas que este mismo modo hubiera dejado.
  await applyRecoveryBeforeStart(process.env, { log: (msg) => console.info(msg) });
  // Puerta de ejecución (primera capa, preventiva): se instala ANTES de crear la
  // aplicación, porque los Worker de BullMQ se crean al arrancar sus módulos.
  // Vigilancia periódica (segunda capa) y readiness. En modo normal no hacen nada.
  installRecoveryWorkerGate(process.env, (msg) => console.info(msg));
  startRecoveryWatchdog(process.env, (msg) => console.info(msg));

  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
    abortOnError: false,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();

  const logger = app.get(Logger);
  logger.log('TrasterOS worker started');
  // Solo en producción: en desarrollo un punto de parada lo dispararía.
  if (process.env.NODE_ENV === 'production') startWatchdog();

  const shutdown = async (signal: string): Promise<void> => {
    logger.log(`${signal} received, shutting down worker`);
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

bootstrap().catch((err) => {
  // Si fallamos antes de tener logger configurado, vamos a stderr.

  console.error('Failed to start worker', err);
  process.exit(1);
});
