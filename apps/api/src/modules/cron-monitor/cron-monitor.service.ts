import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Cron, SchedulerRegistry } from '@nestjs/schedule';
import { CRON_HISTORY_SIZE, type AdminCronRunDto } from '@storageos/shared';

import { CRON_STALE_MS, RESUMABLE_CRONS } from '../../common/cron-claim';
import {
  captureCronErrors,
  cronRunContext,
  cronsDraining,
  markCronRunSkipped,
  trackRunningCron,
  type CronRunStore,
} from '../../common/cron-run-context';
import { isRecoveryMode } from '../../common/recovery/recovery-mode';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Prisma } from '@storageos/database';

/** Tipo del job de la librería `cron` (sin depender de ella directamente). */
type CronJob = ReturnType<SchedulerRegistry['getCronJob']>;

/** Lo que se necesita tocar por dentro para saber cuándo termina cada ejecución. */
interface CronInternals {
  _callbacks?: Array<(...args: unknown[]) => unknown>;
  context?: unknown;
}

/** Proceso que ejecuta las tareas: el worker lo indica al arrancar. */
const PROCESS_NAME = process.env.APP_PROCESS === 'worker' ? 'worker' : 'api';

const RUNS_WHILE_RECOVERING = new Set(['workers.heartbeat']);
const markRunSkipped = () => markCronRunSkipped();

/** Las tareas más frecuentes que esto se recuperan solas: no se dan por perdidas. */
const MISSABLE_PERIOD_SECONDS = 3600;
/** Margen para no dar por perdida la que está a punto de ejecutarse. */
const MISSED_GRACE_MS = 60_000;

/**
 * Vigila TODAS las tareas programadas (`@Cron`) sin tocarlas: al arrancar
 * registra cada una con su expresión y su próxima ejecución (y detecta las que
 * tocaban con el proceso parado), y en cada ejecución anota cuándo empezó,
 * cuánto tardó y si terminó bien o con errores.
 * Best-effort: un fallo al anotar nunca afecta a la tarea.
 */
@Injectable()
export class CronMonitorService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CronMonitorService.name);

  constructor(
    private readonly registry: SchedulerRegistry,
    private readonly admin: PrismaAdminService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    captureCronErrors();
    const jobs = this.registry.getCronJobs();
    for (const [name, job] of jobs) {
      // Si no se puede envolver, en modo recuperación se para: nunca sin freno.
      if (!this.instrument(name, job) && isRecoveryMode() && !RUNS_WHILE_RECOVERING.has(name)) {
        void job.stop();
      }
    }
    // Sin esperar: el arranque no depende de esto.
    void Promise.all([...jobs].map(([name, job]) => this.register(name, job))).then(() =>
      this.forgetRemoved([...jobs.keys()]),
    );
  }

  /** Envuelve la ejecución para saber cuándo termina y con qué resultado. */
  instrument(name: string, job: CronJob): boolean {
    const internals = job as unknown as CronInternals;
    const callbacks = internals._callbacks;
    if (!Array.isArray(callbacks) || callbacks.length === 0) {
      this.logger.warn(`[cron-monitor] no se puede seguir el resultado de ${name}`);
      return false;
    }
    // Modo recuperación: la tarea no se ejecuta (salvo la señal de vida).
    const originals =
      isRecoveryMode() && !RUNS_WHILE_RECOVERING.has(name) ? [markRunSkipped] : [...callbacks];
    internals._callbacks = [
      (...args: unknown[]) =>
        cronsDraining()
          ? undefined
          : trackRunningCron(
              this.track(name, job, async () => {
                for (const callback of originals) {
                  await callback.apply(internals.context ?? job, args);
                }
              }),
            ),
    ];
    return true;
  }

  async track(name: string, job: CronJob, run: () => Promise<void>): Promise<void> {
    const startedAt = new Date();
    const started = this.save(name, job, { lastRunAt: startedAt });
    const store: CronRunStore = { errors: [], skipped: false, done: false, job: name, claims: [] };
    try {
      await cronRunContext.run(store, run);
      await this.finishClaims(store);
    } catch (err) {
      store.errors.push(err instanceof Error ? err.message : String(err));
      this.logger.error(`[cron-monitor] ${name}: ${store.errors.at(-1)}`);
    } finally {
      store.done = true;
    }
    await started;
    const finishedAt = new Date();
    // Una vuelta que no ha hecho nada (la hizo otra réplica) no entra en el historial.
    if (!store.skipped || store.errors.length > 0) {
      await this.remember(name, {
        at: startedAt.toISOString(),
        status: store.errors.length > 0 ? 'error' : 'ok',
        durationMs: Math.min(finishedAt.getTime() - startedAt.getTime(), 2_000_000_000),
        error: store.errors[0]?.slice(0, 200) ?? null,
      });
    }
    const timing = {
      lastFinishedAt: finishedAt,
      lastDurationMs: Math.min(finishedAt.getTime() - startedAt.getTime(), 2_000_000_000),
    };
    if (store.errors.length > 0) {
      await this.save(
        name,
        job,
        { ...timing, lastErrorAt: finishedAt, lastError: store.errors[0]!.slice(0, 500) },
        { consecutiveFailures: { increment: 1 } },
      );
    } else if (store.skipped) {
      await this.save(name, job, { lastFinishedAt: finishedAt });
    } else {
      await this.save(name, job, {
        ...timing,
        lastSuccessAt: finishedAt,
        consecutiveFailures: 0,
        missedAt: null,
      });
    }
  }

  /** Lo reservado en esta ejecución ha llegado al final. */
  private async finishClaims(store: CronRunStore): Promise<void> {
    for (const { name, runOn } of store.claims ?? []) {
      try {
        await this.admin.cronRun.updateMany({
          where: { name, runOn },
          data: { finishedAt: new Date() },
        });
      } catch (err) {
        this.warn(name, err);
      }
    }
  }

  /** Retoma hoy las tareas que se quedaron a medias porque cayó el proceso. */
  @Cron('*/15 * * * *', { name: 'cron-runs.resume' })
  async resumeInterrupted(now = new Date()): Promise<number> {
    const midnight = new Date(now);
    midnight.setUTCHours(0, 0, 0, 0);
    const stale = await this.admin.cronRun.findMany({
      where: {
        finishedAt: null,
        job: { in: RESUMABLE_CRONS },
        createdAt: { gte: midnight, lt: new Date(now.getTime() - CRON_STALE_MS) },
      },
      select: { job: true },
    });
    const jobs = this.registry.getCronJobs();
    let resumed = 0;
    for (const name of new Set(stale.map((r) => r.job!))) {
      const job = jobs.get(name);
      if (!job) continue; // La tiene el otro proceso.
      this.logger.warn(`[cron-monitor] se retoma ${name}, que se quedó a medias`);
      job.fireOnTick();
      resumed += 1;
    }
    return resumed;
  }

  /** Alta al arrancar. Si la ejecución prevista pasó con todo parado, queda anotada. */
  private async register(name: string, job: CronJob): Promise<void> {
    try {
      const previous = await this.admin.cronHeartbeat.findUnique({ where: { name } });
      const period = periodSeconds(job);
      const expected = previous?.nextRunAt ?? null;
      const missed =
        expected !== null &&
        (period ?? 0) >= MISSABLE_PERIOD_SECONDS &&
        expected.getTime() < Date.now() - MISSED_GRACE_MS &&
        (!previous?.lastRunAt || previous.lastRunAt.getTime() < expected.getTime() - 1000);
      await this.save(name, job, missed ? { missedAt: expected } : {});
      if (missed) {
        await this.remember(name, {
          at: expected.toISOString(),
          status: 'missed',
          durationMs: null,
          error: null,
        });
      }
      await this.admin.$executeRaw`
        UPDATE cron_heartbeats
           SET processes = array_append(array_remove(processes, ${PROCESS_NAME}), ${PROCESS_NAME})
         WHERE name = ${name}`;
    } catch (err) {
      this.warn(name, err);
    }
  }

  /**
   * Una tarea que se quita del código o cambia de nombre se quedaba para
   * siempre como «atrasada». Con el registro vacío (arranque raro) no se borra nada.
   */
  private async forgetRemoved(names: string[]): Promise<void> {
    if (names.length === 0) return;
    try {
      await this.admin.cronHeartbeat.deleteMany({
        where: {
          name: { notIn: names },
          OR: [
            { processes: { equals: [PROCESS_NAME] } },
            { processes: { isEmpty: true }, process: PROCESS_NAME },
          ],
        },
      });
      // Las que ahora solo corren en el otro proceso.
      await this.admin.$executeRaw`
        UPDATE cron_heartbeats SET processes = array_remove(processes, ${PROCESS_NAME})
         WHERE NOT (name = ANY(${names})) AND ${PROCESS_NAME} = ANY(processes)`;
    } catch (err) {
      this.warn('las tareas retiradas', err);
    }
  }

  /** Añade una ejecución al historial corto (se quedan las últimas). */
  private async remember(name: string, run: AdminCronRunDto): Promise<void> {
    try {
      const entry = JSON.stringify([run]);
      const last = `$[0 to ${CRON_HISTORY_SIZE - 1}]`;
      await this.admin.$executeRaw`
        UPDATE cron_heartbeats
           SET history = jsonb_path_query_array(${entry}::jsonb || history, ${last}::jsonpath)
         WHERE name = ${name}`;
    } catch (err) {
      this.warn(name, err);
    }
  }

  private async save(
    name: string,
    job: CronJob,
    data: Omit<Prisma.CronHeartbeatUpdateInput, 'name' | 'consecutiveFailures'> & {
      consecutiveFailures?: number;
    },
    extra: Pick<Prisma.CronHeartbeatUpdateInput, 'consecutiveFailures'> = {},
  ): Promise<void> {
    try {
      const base = {
        process: PROCESS_NAME,
        expression: String(job.cronTime.source),
        nextRunAt: job.nextDate().toJSDate(),
        timeZone: (job.cronTime as { timeZone?: string }).timeZone ?? null,
        periodSeconds: periodSeconds(job),
      };
      await this.admin.cronHeartbeat.upsert({
        where: { name },
        create: {
          processes: [PROCESS_NAME],
          ...base,
          ...(data as Omit<Prisma.CronHeartbeatCreateInput, 'name' | 'process' | 'expression'>),
          ...(extra.consecutiveFailures ? { consecutiveFailures: 1 } : {}),
          name,
        },
        update: { ...base, ...data, ...extra },
      });
    } catch (err) {
      this.warn(name, err);
    }
  }

  private warn(what: string, err: unknown): void {
    this.logger.warn(
      `[cron-monitor] no se pudo anotar ${what}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Separación entre las dos próximas ejecuciones. */
function periodSeconds(job: CronJob): number | null {
  try {
    const [a, b] = job.nextDates(2);
    return a && b ? Math.round((b.toMillis() - a.toMillis()) / 1000) : null;
  } catch {
    return null;
  }
}
