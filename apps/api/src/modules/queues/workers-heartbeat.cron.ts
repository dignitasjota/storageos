import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Queue } from 'bullmq';

import { recoveryWorkerReady } from '../../common/recovery/recovery-gate';

import { QUEUE_BILLING } from './queue-names';

export const WORKERS_HEARTBEAT_KEY = 'workers:heartbeat';
/** Clave de readiness: solo existe cuando el proceso PUEDE procesar trabajos. */
export const WORKERS_READY_KEY = 'workers:ready';
/** Horas de los últimos arranques del worker (para ver si se reinicia en bucle). */
export const WORKERS_BOOTS_KEY = 'workers:boots';
/** TTL 3 minutos: si faltan 3 latidos seguidos, el proceso está caído. */
export const WORKERS_HEARTBEAT_TTL_SECONDS = 180;
/** Intervalo del latido. */
export const WORKERS_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * Latido del proceso que ejecuta los workers.
 *
 * Desde el modo recuperación NO es un `@Cron`: un `@Cron` depende de
 * `ScheduleModule`, y `DISABLE_SCHEDULED_TASKS=true` lo apagaría. Sin latido,
 * el healthcheck del contenedor fallaría aunque el proceso esté vivo. Por eso
 * el latido usa un temporizador propio:
 *  - primer latido inmediato al arrancar (el proceso ya tiene aplicadas las
 *    pausas de recuperación cuando llega aquí);
 *  - después cada minuto, sin solaparse (si un latido sigue en curso, el
 *    siguiente se salta);
 *  - errores de Redis registrados, sin tumbar el proceso;
 *  - el temporizador se limpia en `onModuleDestroy`.
 *
 * Escribe dos claves con TTL de 3 minutos:
 *  - `workers:heartbeat`: el proceso está vivo (lo lee el healthcheck del
 *    contenedor y `GET /health/worker`).
 *  - `workers:ready`: el proceso puede procesar trabajos. En modo recuperación
 *    solo existe cuando el plan es válido y las pausas están aplicadas. Si no,
 *    la clave se borra, para que nadie crea que el worker está listo.
 *
 * Se registra con el spread `WORKERS_ENABLED_IN_API`: en producción lo escribe
 * `apps/worker`; en dev/test lo escribe el propio API.
 */
@Injectable()
export class WorkersHeartbeatCron implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkersHeartbeatCron.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private beating = false;

  // Cualquier cola sirve: solo queremos su conexión Redis.
  constructor(@InjectQueue(QUEUE_BILLING) private readonly queue: Queue) {}

  /** Primer latido al arrancar y temporizador periódico. */
  async onApplicationBootstrap(): Promise<void> {
    if (process.env.APP_PROCESS === 'worker') await this.recordBoot();
    await this.beat();
    this.timer = setInterval(() => {
      void this.beat();
    }, WORKERS_HEARTBEAT_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async recordBoot(): Promise<void> {
    try {
      const client = await this.queue.client;
      await client.lpush(WORKERS_BOOTS_KEY, new Date().toISOString());
      await client.ltrim(WORKERS_BOOTS_KEY, 0, 9);
      await client.expire(WORKERS_BOOTS_KEY, 3600);
    } catch (err) {
      this.logger.error(`no se pudo anotar el arranque: ${(err as Error).message}`);
    }
  }

  /** Un latido. Nunca lanza y nunca se solapa con otro. */
  async beat(): Promise<void> {
    if (this.beating) return;
    this.beating = true;
    try {
      const client = await this.queue.client;
      const now = new Date().toISOString();
      await client.set(WORKERS_HEARTBEAT_KEY, now, 'EX', WORKERS_HEARTBEAT_TTL_SECONDS);
      if (recoveryWorkerReady()) {
        await client.set(WORKERS_READY_KEY, now, 'EX', WORKERS_HEARTBEAT_TTL_SECONDS);
      } else {
        await client.del(WORKERS_READY_KEY);
      }
    } catch (err) {
      this.logger.error(`heartbeat fallo: ${(err as Error).message}`);
    } finally {
      this.beating = false;
    }
  }
}
