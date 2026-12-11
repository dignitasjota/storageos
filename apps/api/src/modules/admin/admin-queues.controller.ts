import {
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import {
  ADMIN_QUEUE_INFO,
  adminQueueLabel,
  BULK_RETRY_WINDOW_HOURS,
  JOB_EXPIRY_HOURS,
} from '@storageos/shared';
import { Job, Queue } from 'bullmq';

import { Public } from '../../common/decorators/public.decorator';
import { withTimeout } from '../../common/with-timeout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { failedJobsSince, jobFailedAt } from '../queues/failed-jobs';
import { jobExpired } from '../queues/job-expiry';

import { AdminAudit, AdminAuditRead } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { maskJobData, maskReason } from './job-data-mask';
import { QueueInspectorService } from './queue-inspector.service';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { queueProblems } from './system-watch-queues';

import type {
  AdminFailedJobsPageDto,
  AdminQueueStatusDto,
  AdminRetryPreviewDto,
  AdminRetryResultDto,
} from '@storageos/shared';

/** Jobs por vuelta al limpiar una cola entera. */
const BATCH_SIZE = 1000;
/** Lo que se enseña como mucho de los datos de un job. */
const JOB_DATA_MAX = 2000;
/** Con Redis caído, la pantalla responde con un error en vez de esperar. */
const REDIS_TIMEOUT_MS = 5_000;

const iso = (ms: number | undefined): string | null => (ms ? new Date(ms).toISOString() : null);

/** Las colas BullMQ vistas por el super admin, sin montar un Bull Board. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/queues')
export class AdminQueuesController {
  constructor(
    private readonly inspector: QueueInspectorService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Get()
  async list(): Promise<AdminQueueStatusDto[]> {
    return this.orUnavailable(
      (async () => {
        const workerDown = await this.inspector.workerDown();
        return Promise.all(this.inspector.queues.map((queue) => this.status(queue, workerDown)));
      })(),
    );
  }

  private async status(queue: Queue, workerDown: boolean): Promise<AdminQueueStatusDto> {
    const [counts, failedJobs, paused] = await Promise.all([
      queue.getJobCounts(
        'waiting',
        'paused',
        'prioritized',
        'active',
        'delayed',
        'failed',
        'completed',
      ),
      queue.getFailed(0, 9),
      queue.isPaused(),
    ]);
    const pause = paused ? await this.inspector.pauseInfo(queue.name) : null;
    const problems = await queueProblems(this.inspector, queue, {
      workerDown,
      now: Date.now(),
    }).catch(() => []);
    return {
      name: queue.name,
      label: adminQueueLabel(queue.name),
      paused,
      pausedAt: pause?.at ?? null,
      pausedBy: pause?.by ?? null,
      keepsFailed: ADMIN_QUEUE_INFO[queue.name]?.keepsFailed ?? true,
      issues: problems.map((p) => p.message),
      counts: {
        // Al pausar, lo que esperaba pasa a «paused»: sigue esperando.
        waiting: (counts.waiting ?? 0) + (counts.paused ?? 0) + (counts.prioritized ?? 0),
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
        completed: counts.completed ?? 0,
      },
      recentFailed: failedJobs.filter(Boolean).map((job) => ({
        id: String(job.id ?? ''),
        name: job.name,
        failedReason: job.failedReason ? maskReason(job.failedReason) : null,
        attemptsMade: job.attemptsMade,
        failedAt: iso(jobFailedAt(job)),
        expired: jobExpired(queue.name, job),
      })),
    };
  }

  /** Jobs fallidos de una cola, con lo personal tapado. */
  @RequireSuperadmin()
  @AdminAuditRead('admin.queue.failed_viewed', 'queue', { once: true })
  @Get(':name/failed')
  async failed(
    @Param('name') name: string,
    @Query('page') pageRaw?: string,
  ): Promise<AdminFailedJobsPageDto> {
    const queue = this.inspector.byName(name);
    const page = Math.max(1, Math.floor(Number(pageRaw) || 1));
    const pageSize = 25;
    const start = (page - 1) * pageSize;
    const [total, jobs] = await this.orUnavailable(
      Promise.all([queue.getFailedCount(), queue.getFailed(start, start + pageSize - 1)]),
    );
    return {
      total,
      page,
      pageSize,
      items: jobs.filter(Boolean).map((job) => ({
        id: String(job.id ?? ''),
        name: job.name,
        failedReason: job.failedReason ?? null,
        attemptsMade: job.attemptsMade,
        failedAt: iso(jobFailedAt(job)),
        expired: jobExpired(queue.name, job),
        data: JSON.stringify(maskJobData(job.data)).slice(0, JOB_DATA_MAX),
      })),
    };
  }

  /** Los datos de un job sin tapar: queda anotado quién los ha visto. */
  @RequireSuperadmin()
  @AdminAuditRead('admin.queue.job_data_viewed', 'queue')
  @Get(':name/jobs/:id/data')
  async jobData(@Param('name') name: string, @Param('id') id: string): Promise<{ data: string }> {
    const job = await this.failedJob(name, id);
    return { data: JSON.stringify(job.data ?? {}).slice(0, JOB_DATA_MAX * 5) };
  }

  /** Qué relanzaría «Reintentar», para confirmarlo antes. */
  @RequireSuperadmin()
  @Get(':name/retry-preview')
  async retryPreview(@Param('name') name: string): Promise<AdminRetryPreviewDto> {
    const queue = this.inspector.byName(name);
    const [total, recent] = await this.orUnavailable(
      Promise.all([queue.getFailedCount(), failedJobsSince(queue, windowStart())]),
    );
    const eligible = recent.filter((job) => !jobExpired(name, job));
    return {
      total,
      eligible: eligible.length,
      older: Math.max(total - recent.length, 0),
      expired: recent.length - eligible.length,
      oldestEligibleAt: iso(eligible.at(-1) && jobFailedAt(eligible.at(-1)!)),
      newestEligibleAt: iso(eligible[0] && jobFailedAt(eligible[0])),
      windowHours: BULK_RETRY_WINDOW_HOURS,
      expiryHours: ADMIN_QUEUE_INFO[name]?.expiring.length ? JOB_EXPIRY_HOURS : null,
    };
  }

  /** Deja de procesar la cola: lo que entra espera. */
  @RequireSuperadmin()
  @AdminAudit('admin.queue.paused')
  @Post(':name/pause')
  @HttpCode(HttpStatus.OK)
  async pause(
    @Param('name') name: string,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<{ paused: true }> {
    const queue = this.inspector.byName(name);
    const who = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { fullName: true, email: true },
    });
    await this.orUnavailable(
      (async () => {
        await queue.pause();
        await this.inspector.setPauseInfo(name, {
          at: new Date().toISOString(),
          by: who?.fullName || who?.email || null,
        });
      })(),
    );
    return { paused: true };
  }

  @RequireSuperadmin()
  @AdminAudit('admin.queue.resumed')
  @Post(':name/resume')
  @HttpCode(HttpStatus.OK)
  async resume(@Param('name') name: string): Promise<{ paused: false }> {
    const queue = this.inspector.byName(name);
    await this.orUnavailable(
      (async () => {
        await queue.resume();
        await this.inspector.clearPauseInfo(name);
      })(),
    );
    return { paused: false };
  }

  /** Reintenta un job fallido concreto. Si ha caducado, el procesador lo descarta. */
  @RequireSuperadmin()
  @AdminAudit('admin.queue.job_retried', undefined, { result: true })
  @Post(':name/jobs/:id/retry')
  @HttpCode(HttpStatus.OK)
  async retryJob(
    @Param('name') name: string,
    @Param('id') id: string,
  ): Promise<{ ok: true; job: string; expired: boolean }> {
    const job = await this.failedJob(name, id);
    const expired = jobExpired(name, job);
    await this.stillFailed(job.retry());
    return { ok: true, job: job.name, expired };
  }

  /** Elimina un job fallido concreto. En el registro queda qué era. */
  @RequireSuperadmin()
  @AdminAudit('admin.queue.job_removed', undefined, { result: true })
  @Delete(':name/jobs/:id')
  @HttpCode(HttpStatus.OK)
  async removeJob(
    @Param('name') name: string,
    @Param('id') id: string,
  ): Promise<{ ok: true; job: string; createdAt: string | null; failedAt: string | null }> {
    const job = await this.failedJob(name, id);
    await this.stillFailed(job.remove());
    return {
      ok: true,
      job: job.name,
      createdAt: iso(job.timestamp),
      failedAt: iso(job.finishedOn),
    };
  }

  /**
   * Reintenta los que han fallado en las últimas 24 horas y no han caducado.
   * La lista se fija al empezar y cada uno se relanza una sola vez: los que
   * vuelvan a fallar mientras tanto no se recogen otra vez.
   */
  @RequireSuperadmin()
  @AdminAudit('admin.queue.failed_retried', undefined, { result: true })
  @Post(':name/retry-failed')
  @HttpCode(HttpStatus.OK)
  async retryFailed(@Param('name') name: string): Promise<AdminRetryResultDto> {
    const queue = this.inspector.byName(name);
    const [total, recent] = await this.orUnavailable(
      Promise.all([queue.getFailedCount(), failedJobsSince(queue, windowStart())]),
    );
    const eligible = recent.filter((job) => !jobExpired(name, job));
    let retried = 0;
    for (const job of eligible) {
      try {
        await job.retry();
        retried += 1;
      } catch {
        // Cambió de estado entre el listado y el reintento.
      }
    }
    return {
      retried,
      older: Math.max(total - recent.length, 0),
      expired: recent.length - eligible.length,
    };
  }

  /** Elimina los jobs fallidos de una cola. */
  @RequireSuperadmin()
  @AdminAudit('admin.queue.failed_cleaned', undefined, { result: true })
  @Post(':name/clean-failed')
  @HttpCode(HttpStatus.OK)
  async cleanFailed(@Param('name') name: string): Promise<{ cleaned: number }> {
    const queue = this.inspector.byName(name);
    let cleaned = 0;
    for (;;) {
      const removed = await this.orUnavailable(queue.clean(0, BATCH_SIZE, 'failed'));
      cleaned += removed.length;
      if (removed.length < BATCH_SIZE) break;
    }
    return { cleaned };
  }

  private async failedJob(name: string, id: string): Promise<Job> {
    const job = await this.orUnavailable(this.inspector.byName(name).getJob(id));
    if (!job || !(await job.isFailed())) throw jobGone();
    return job;
  }

  /** Otra persona lo reintentó o lo borró a la vez. */
  private async stillFailed(action: Promise<unknown>): Promise<void> {
    try {
      await action;
    } catch {
      throw new ConflictException({
        code: 'job_changed',
        message: 'El trabajo ya no está entre los fallidos',
      });
    }
  }

  private async orUnavailable<T>(work: Promise<T>): Promise<T> {
    try {
      return await withTimeout(work, REDIS_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Sin respuesta')) {
        throw new ServiceUnavailableException({
          code: 'redis_unavailable',
          message: 'Redis no responde: no se puede consultar las colas.',
        });
      }
      throw err;
    }
  }
}

const windowStart = (): number => Date.now() - BULK_RETRY_WINDOW_HOURS * 3_600_000;

const jobGone = (): NotFoundException =>
  new NotFoundException({
    code: 'job_not_found',
    message: 'El trabajo ya no está entre los fallidos',
  });
