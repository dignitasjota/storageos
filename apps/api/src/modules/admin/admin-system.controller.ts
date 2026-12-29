import { InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, Logger, UseGuards } from '@nestjs/common';
import { Queue } from 'bullmq';

import { Public } from '../../common/decorators/public.decorator';
import { isRecoveryMode } from '../../common/recovery/recovery-mode';
import { withTimeout } from '../../common/with-timeout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { QUEUE_BILLING } from '../queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../queues/workers-heartbeat.cron';

import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { QueueInspectorService, REDIS_WARN_PCT, type RedisMemory } from './queue-inspector.service';

import type { AdminSystemHealthDto, AdminSystemServiceDto } from '@storageos/shared';

/** Lo que se espera como mucho a cada comprobación. */
const CHECK_TIMEOUT_MS = 4_000;

const mb = (bytes: number) => Math.round(bytes / 1_048_576);

const RECOVERY_SERVICE: AdminSystemServiceDto = {
  key: 'recovery',
  label: 'Modo recuperación',
  status: 'down',
  detail: 'Activo: sin cobros, envíos, escalado de impagos ni órdenes a equipos',
  latencyMs: null,
};

/**
 * Estado en vivo de las dependencias (Postgres, Redis, MinIO y el worker). Cada
 * una tiene su tiempo máximo: una caída no deja la pantalla esperando.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/system-health')
export class AdminSystemController {
  private readonly logger = new Logger(AdminSystemController.name);

  constructor(
    private readonly admin: PrismaAdminService,
    @InjectQueue(QUEUE_BILLING) private readonly queue: Queue,
    private readonly files: FilesService,
    private readonly inspector: QueueInspectorService,
  ) {}

  @Get()
  async health(@CurrentSuperAdmin() who: AuthenticatedSuperAdmin): Promise<AdminSystemHealthDto> {
    // El error en crudo lleva nombres y puertos internos: solo el superadmin.
    const detailed = who.role === 'superadmin';
    let memory: RedisMemory | null = null;
    const [database, redis, minio] = await Promise.all([
      this.check('database', 'Base de datos (Postgres)', detailed, async () => {
        await this.admin.$queryRaw`SELECT 1`;
        return {};
      }),
      this.check('redis', 'Redis', detailed, async () => {
        const client = await this.queue.client;
        if ((await client.ping()) !== 'PONG') throw new Error('Sin respuesta PONG');
        memory = await this.inspector.memory().catch(() => null);
        if (!memory) return {};
        return {
          detail: `Memoria: ${mb(memory.usedBytes)} de ${mb(memory.maxBytes)} MB (${memory.pct} %)`,
          warning: memory.pct >= REDIS_WARN_PCT,
          usagePct: memory.pct,
        };
      }),
      this.check('minio', 'Almacenamiento (MinIO)', detailed, async () => {
        await this.files.ping();
        return {};
      }),
    ]);
    return {
      checkedAt: new Date().toISOString(),
      services: [
        database,
        redis,
        minio,
        await this.checkWorker(detailed, memory),
        ...(isRecoveryMode() ? [RECOVERY_SERVICE] : []),
      ],
    };
  }

  private async check(
    key: string,
    label: string,
    detailed: boolean,
    fn: () => Promise<{ detail?: string; warning?: boolean; usagePct?: number }>,
  ): Promise<AdminSystemServiceDto> {
    const start = Date.now();
    try {
      const {
        detail = null,
        warning = false,
        usagePct = null,
      } = await withTimeout(fn(), CHECK_TIMEOUT_MS);
      return {
        key,
        label,
        status: 'up',
        detail,
        warning,
        usagePct,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        key,
        label,
        status: 'down',
        detail: this.errorDetail(key, err, detailed),
        latencyMs: Date.now() - start,
      };
    }
  }

  private async checkWorker(
    detailed: boolean,
    memory: RedisMemory | null,
  ): Promise<AdminSystemServiceDto> {
    const base = { key: 'worker', label: 'Worker (tareas en segundo plano)', latencyMs: null };
    try {
      const heartbeat = await withTimeout(
        (async () => (await this.queue.client).get(WORKERS_HEARTBEAT_KEY))(),
        CHECK_TIMEOUT_MS,
      );
      if (heartbeat) return { ...base, status: 'up', detail: null, heartbeatAt: heartbeat };
      return {
        ...base,
        status: 'down',
        // Con Redis lleno el worker no puede escribir su señal aunque funcione.
        detail:
          memory && memory.pct >= 95
            ? 'Redis está lleno: el worker no puede escribir su señal.'
            : 'Sin señal en los últimos 3 minutos',
      };
    } catch (err) {
      return { ...base, status: 'down', detail: this.errorDetail('worker', err, detailed) };
    }
  }

  private errorDetail(key: string, err: unknown, detailed: boolean): string {
    const message = (err as Error).message;
    this.logger.warn(`Comprobación de ${key}: ${message}`);
    return detailed ? message : 'No responde';
  }
}
