import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, ServiceUnavailableException, VERSION_NEUTRAL } from '@nestjs/common';
import { Queue } from 'bullmq';

import { Public } from '../../common/decorators/public.decorator';
import { withTimeout } from '../../common/with-timeout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { QUEUE_BILLING } from '../queues/queues.module';
import { WORKERS_HEARTBEAT_KEY, WORKERS_READY_KEY } from '../queues/workers-heartbeat.cron';

/** Un monitor externo debe recibir un 503, no quedarse esperando. */
const CHECK_TIMEOUT_MS = 3_000;

/**
 * Endpoints de health. Se montan como `VERSION_NEUTRAL` para que tanto
 * `/health` como `/v1/health` respondan sin redirect. La infraestructura
 * (Nginx Proxy Manager, Uptime Kuma) apunta aqui y no queremos que un
 * redirect 308 se le indigeste a un health checker simple.
 *
 * - `GET /health` — liveness: el proceso esta vivo y atiende HTTP.
 * - `GET /health/ready` — readiness: ademas comprueba Postgres y Redis.
 *   Es el que debe monitorizar Uptime Kuma: un `ok` aqui significa que la
 *   aplicacion puede servir requests de verdad, no solo que Node responde.
 */
@Public()
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(
    private readonly admin: PrismaAdminService,
    @InjectQueue(QUEUE_BILLING) private readonly queue: Queue,
  ) {}

  @Get()
  check() {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async ready() {
    const checks: { database: 'up' | 'down'; redis: 'up' | 'down' } = {
      database: 'down',
      redis: 'down',
    };
    try {
      await withTimeout(Promise.resolve(this.admin.$queryRaw`SELECT 1`), CHECK_TIMEOUT_MS);
      checks.database = 'up';
    } catch {
      // database queda 'down'
    }
    try {
      // La conexion ioredis de BullMQ ya existe; un PING no crea nada nuevo.
      const pong = await withTimeout(
        (async () => (await this.queue.client).ping())(),
        CHECK_TIMEOUT_MS,
      );
      if (pong === 'PONG') checks.redis = 'up';
    } catch {
      // redis queda 'down'
    }
    if (checks.database !== 'up' || checks.redis !== 'up') {
      throw new ServiceUnavailableException({
        code: 'not_ready',
        message: 'Dependencias no disponibles',
        details: checks,
      });
    }
    return {
      status: 'ok',
      checks,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Latido del proceso de workers (crons + processors). `WorkersHeartbeatCron`
   * escribe `workers:heartbeat` cada minuto con TTL 3 min desde el proceso
   * que ejecuta los workers; si la clave falta, los crons llevan >3 min sin
   * correr (proceso caido o colgado) y devolvemos 503 para que Uptime Kuma
   * alerte.
   */
  @Get('worker')
  async worker() {
    let lastHeartbeat: string | null = null;
    try {
      lastHeartbeat = await withTimeout(
        (async () => (await this.queue.client).get(WORKERS_HEARTBEAT_KEY))(),
        CHECK_TIMEOUT_MS,
      );
    } catch {
      // Redis caido: el heartbeat tampoco es legible.
    }
    if (!lastHeartbeat) {
      throw new ServiceUnavailableException({
        code: 'worker_stale',
        message: 'Sin heartbeat de los workers en los ultimos 3 minutos',
      });
    }
    // `ready=false` con 200: el proceso está vivo pero NO procesa trabajos
    // (modo recuperación sin plan válido o sin pausas aplicadas). No se
    // convierte en 503 para no tratar una recuperación controlada como caída.
    let ready: string | null = null;
    try {
      ready = await withTimeout(
        (async () => (await this.queue.client).get(WORKERS_READY_KEY))(),
        CHECK_TIMEOUT_MS,
      );
    } catch {
      // Redis lento: sin readiness conocida no se afirma que esté listo.
    }
    return {
      status: 'ok',
      ready: ready !== null,
      lastHeartbeat,
      timestamp: new Date().toISOString(),
    };
  }
}
