import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { adminCronLabel } from '@storageos/shared';
import { Queue } from 'bullmq';

import { escapeHtml } from '../../common/tenant-email-layout';
import { withTimeout } from '../../common/with-timeout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { SuperAdminPushService } from '../push/super-admin-push.service';
import { QUEUE_BILLING } from '../queues/queues.module';
import { WORKERS_BOOTS_KEY, WORKERS_HEARTBEAT_KEY } from '../queues/workers-heartbeat.cron';

import { AdminOpsHealthService } from './admin-ops-health.service';
import { loadDeliveryPrefs, reminderMinutes } from './alert-delivery';
import { openIncident } from './alert-incidents';
import { AlertResolvedService } from './alert-resolved.service';
import { claimAlert } from './alert-state';
import { backupProblems } from './backup-watch';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';
import { QueueInspectorService, REDIS_WARN_PCT } from './queue-inspector.service';
import { capacityProblems, SystemCapacityService } from './system-capacity.service';
import { SystemMaintenanceService } from './system-maintenance.service';
import { queueProblems, type SystemProblem } from './system-watch-queues';

/** A partir de cuánto retraso una tarea merece un aviso. */
const CRON_LATE_MS = 60 * 60 * 1000;
/** Por defecto, no se repite el aviso del mismo problema antes de este plazo. */
const REPEAT_HOURS = 6;
/** Una tarea que falla se recuerda una vez al día; una ejecución perdida, una sola vez. */
const FAILED_CRON_REPEAT_MINUTES = 24 * 60;
const MISSED_CRON_REPEAT_MINUTES = 60 * 24 * 60;
/** Las tareas frecuentes avisan a la tercera vez seguida; el resto, a la primera. */
const FREQUENT_PERIOD_SECONDS = 6 * 3600;
const FREQUENT_FAILURES = 3;
/** Con Redis caído, `get` se queda esperando: pasado esto, se da por caído. */
const REDIS_TIMEOUT_MS = 5_000;
/** Arranques del worker en este plazo que indican que se reinicia en bucle. */
const BOOT_WINDOW_MS = 15 * 60_000;
const BOOT_LIMIT = 4;
/** Con Redis así de lleno, el worker no puede ni escribir su señal de vida. */
const REDIS_FULL_PCT = 95;
/** La primera pasada tras un mantenimiento lo dice en el título. */
const AFTER_MAINTENANCE_MS = 15 * 60_000;

/** Tareas que ya avisan por su cuenta cuando fallan: aquí no se repite. */
const OWN_FAILURE_NOTICE = new Set(['webhooks.deliveries.cleanup']);

/** Lo que no se puede comprobar con Redis caído: no se da por resuelto. */
const NEEDS_REDIS = /^system:(worker$|worker-restarts$|redis-memory$|queue-)/;
/** Los problemas de tareas se resuelven en un solo mensaje. */
const SINGLE_RESOLVE =
  /^system:(worker$|worker-restarts$|redis$|redis-memory$|minio$|disk$|memory$|queue-)/;

/**
 * En modo mantenimiento no avisa, ni abre ni cierra problemas: lo que siga mal
 * al terminar se avisa entonces.
 *
 * Avisa por los canales del super admin si el worker no late, Redis no responde
 * o está casi lleno, MinIO no contesta, el disco o la memoria del servidor se
 * acaban, una cola se queda atrás o una tarea
 * falla, se atrasa o se pierde. Corre en el API y no depende del worker para
 * nada: el push sale desde aquí y, sin emails en Alertas, el correo va a los
 * super admins.
 */
@Injectable()
export class SystemWatchService {
  private readonly logger = new Logger(SystemWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly ops: AdminOpsHealthService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly push: SuperAdminPushService,
    private readonly resolved: AlertResolvedService,
    @InjectQueue(QUEUE_BILLING) private readonly queue: Queue,
    private readonly inspector: QueueInspectorService,
    private readonly files: FilesService,
    private readonly maintenance: SystemMaintenanceService,
    private readonly capacity: SystemCapacityService,
  ) {}

  async check(now = new Date()): Promise<{ problems: string[] }> {
    const maintenance = await this.maintenance.state(now);
    if (maintenance.active) return { problems: [] };
    const justEnded =
      maintenance.until !== null &&
      now.getTime() - Date.parse(maintenance.until) < AFTER_MAINTENANCE_MS;
    /** Todo lo que está mal ahora, se avise o no en esta pasada. */
    const present: SystemProblem[] = [];
    /** Siguen abiertos aunque ahora no se anuncien. */
    const kept: string[] = [];
    let redisDown = false;
    let workerDown = false;
    try {
      workerDown = !(await this.redis((c) => c.get(WORKERS_HEARTBEAT_KEY)));
    } catch (err) {
      this.logger.warn(`Redis: ${(err as Error).message}`);
      redisDown = true;
      present.push({
        id: 'redis',
        title: 'Redis no responde',
        message:
          'Redis no responde: las colas están paradas y no se puede saber si el worker funciona.',
      });
    }

    // Con el worker parado, sus tareas van a salir atrasadas una tras otra:
    // es un solo problema.
    let waitingCrons = 0;
    const crons: SystemProblem[] = [];
    for (const cron of await this.ops.crons(now)) {
      const next = cron.nextRunAt ? new Date(cron.nextRunAt).getTime() : null;
      if (cron.overdue && next !== null && now.getTime() - next >= CRON_LATE_MS) {
        if ((workerDown || redisDown) && !(cron.processes ?? []).includes('api')) {
          waitingCrons += 1;
          kept.push(`system:${cron.name}`);
        } else {
          crons.push({
            id: cron.name,
            title: `La tarea «${adminCronLabel(cron.name)}» está atrasada`,
            message: `La tarea «${adminCronLabel(cron.name)}» lleva más de una hora atrasada.`,
          });
        }
      }
      const frequent = (cron.periodSeconds ?? FREQUENT_PERIOD_SECONDS) < FREQUENT_PERIOD_SECONDS;
      if (
        cron.status === 'failed' &&
        !OWN_FAILURE_NOTICE.has(cron.name) &&
        cron.consecutiveFailures >= (frequent ? FREQUENT_FAILURES : 1)
      ) {
        crons.push({
          id: `failed:${cron.name}`,
          title: `La tarea «${adminCronLabel(cron.name)}» está fallando`,
          message: `La tarea «${adminCronLabel(cron.name)}» ha terminado con error${cron.consecutiveFailures > 1 ? ` ${cron.consecutiveFailures} veces seguidas` : ''}: ${(cron.lastError ?? 'sin detalle').slice(0, 160)}`,
          repeatMinutes: FAILED_CRON_REPEAT_MINUTES,
        });
      }
      if (cron.missedAt) {
        crons.push({
          id: `missed:${cron.name}`,
          missedTask: `«${adminCronLabel(cron.name)}» (${spanishTime(cron.missedAt)})`,
          title: `La tarea «${adminCronLabel(cron.name)}» no llegó a ejecutarse`,
          message: `La tarea «${adminCronLabel(cron.name)}» tocaba el ${spanishTime(cron.missedAt)} y no se ejecutó porque el proceso estaba parado.`,
          repeatMinutes: MISSED_CRON_REPEAT_MINUTES,
        });
      }
    }
    if (workerDown) {
      present.push({
        id: 'worker',
        title: 'El worker no da señales de vida',
        message:
          'El worker no da señales de vida.' +
          (waitingCrons > 0 ? ` Hay ${waitingCrons} tareas programadas esperando.` : ''),
      });
    }
    present.push(...crons);
    if (!redisDown) {
      const found = await this.redisProblems(workerDown, now);
      // Con Redis lleno, el worker «caído» es consecuencia: un solo aviso.
      const full = found.find((p) => p.id === 'redis-memory' && p.redisFull);
      const worker = present.findIndex((p) => p.id === 'worker');
      if (full && worker >= 0) {
        present.splice(worker, 1);
        kept.push('system:worker');
        full.message += ' El worker no puede escribir su señal de vida por eso.';
      }
      present.push(...found);
    }
    const minio = await this.minioProblem();
    if (minio) present.push(minio);
    present.push(...capacityProblems(await this.capacity.read()));
    present.push(...(await this.backups(now)));

    // Es crítico: aunque se hayan quitado los recordatorios, se repite.
    const { reminderHours } = await loadDeliveryPrefs(this.admin);
    const repeat = reminderMinutes(reminderHours, REPEAT_HOURS) || REPEAT_HOURS * 60;
    const claimed: SystemProblem[] = [];
    for (const p of present) {
      await openIncident(this.admin, {
        key: `system:${p.id}`,
        alertType: 'system',
        title: p.title,
      });
      if (await claimAlert(this.admin, 'system', p.id, p.repeatMinutes ?? repeat)) {
        claimed.push(p);
      }
    }
    const problems = oneLinePerCause(claimed);
    if (problems.length > 0) {
      await this.notify(
        problems,
        justEnded ? 'Tras el mantenimiento, hay que revisar el sistema' : undefined,
      );
    }
    await this.closeRecovered([...present.map((p) => `system:${p.id}`), ...kept], {
      redisDown,
      workerDown,
      now,
    });
    return { problems };
  }

  private async redisProblems(workerDown: boolean, now: Date): Promise<SystemProblem[]> {
    const found: SystemProblem[] = [];
    const safe = async (what: string, load: () => Promise<void>) => {
      try {
        await withTimeout(load(), REDIS_TIMEOUT_MS);
      } catch (err) {
        this.logger.warn(`Vigilancia de ${what}: ${(err as Error).message}`);
      }
    };
    await safe('la memoria de Redis', async () => {
      const memory = await this.inspector.memory();
      if (memory && memory.pct >= REDIS_WARN_PCT) {
        found.push({
          id: 'redis-memory',
          redisFull: memory.pct >= REDIS_FULL_PCT,
          title: 'Redis está casi lleno',
          message: `Redis está al ${memory.pct} % de su memoria. Si se llena, se paran todas las colas.`,
        });
      }
    });
    await safe('los arranques del worker', async () => {
      const boots = await (await this.queue.client).lrange(WORKERS_BOOTS_KEY, 0, 9);
      const recent = boots.filter((b) => now.getTime() - Date.parse(b) < BOOT_WINDOW_MS);
      if (recent.length >= BOOT_LIMIT) {
        found.push({
          id: 'worker-restarts',
          title: 'El worker se está reiniciando sin parar',
          message: `El worker ha arrancado ${recent.length} veces en los últimos 15 minutos.`,
        });
      }
    });
    for (const queue of this.inspector.queues) {
      await safe(`la cola ${queue.name}`, async () => {
        if (!workerDown) {
          await this.inspector.addWaitingSample(queue.name, {
            at: now.getTime(),
            waiting: await queue.getWaitingCount(),
          });
        }
        found.push(
          ...(await queueProblems(this.inspector, queue, { workerDown, now: now.getTime() })),
        );
      });
    }
    return found;
  }

  private async backups(now: Date): Promise<SystemProblem[]> {
    try {
      const rows = await this.admin.backupStatus.findMany();
      return backupProblems(rows, now, {
        maxAgeHours: process.env.BACKUP_MAX_AGE_HOURS,
        production: process.env.NODE_ENV === 'production',
      });
    } catch (err) {
      this.logger.warn(`Vigilancia de las copias: ${(err as Error).message}`);
      return [];
    }
  }

  private async minioProblem(): Promise<SystemProblem | null> {
    try {
      await withTimeout(this.files.ping(), REDIS_TIMEOUT_MS);
      return null;
    } catch (err) {
      this.logger.warn(`MinIO: ${(err as Error).message}`);
      return {
        id: 'minio',
        title: 'El almacenamiento de ficheros no responde',
        message: 'MinIO no responde: no se pueden subir ni descargar ficheros.',
      };
    }
  }

  private async closeRecovered(
    present: string[],
    state: { redisDown: boolean; workerDown: boolean; now: Date },
  ): Promise<void> {
    const gone = await this.admin.platformAlertIncident.findMany({
      where: { alertType: 'system', key: { notIn: present } },
      select: { key: true },
    });
    const keys = gone
      .map((g) => g.key)
      // Sin Redis (o sin worker) no se sabe si se han arreglado.
      .filter((key) => !(state.redisDown && NEEDS_REDIS.test(key)))
      .filter(
        (key) => !(state.workerDown && /^system:queue-(waiting|growing|stuck|idle):/.test(key)),
      );
    const alone = keys.filter((key) => SINGLE_RESOLVE.test(key));
    const together = keys.filter((key) => !SINGLE_RESOLVE.test(key));
    for (const key of alone) await this.resolved.resolve(key, '/admin/queues', state.now);
    if (together.length === 1) {
      await this.resolved.resolve(together[0]!, '/admin/queues', state.now);
    } else if (together.length > 1) {
      await this.resolved.resolveTogether(together, '/admin/queues', state.now);
    }
    // Si vuelve a caerse, es otro problema: que avise sin esperar.
    if (keys.length > 0) {
      await this.admin.securityAlertState.deleteMany({
        where: { kind: 'system', identifier: { in: keys.map((k) => k.slice('system:'.length)) } },
      });
    }
  }

  private redis<T>(run: (client: Awaited<Queue['client']>) => Promise<T>): Promise<T> {
    return withTimeout(
      (async () => run(await this.queue.client))(),
      REDIS_TIMEOUT_MS,
      'sin respuesta',
    );
  }

  private async notify(problems: string[], title = 'Hay que revisar el sistema'): Promise<void> {
    const body = problems.join('\n');
    await this.admin.superAdminNotification.create({
      data: { type: 'system.attention', title, body, link: '/admin/queues' },
    });
    // Al móvil ya, sin esperar a ninguna tarea: la que envía los push puede
    // estar en el proceso que se ha caído.
    await this.push.sendPending().catch((err: unknown) => {
      this.logger.warn(`Aviso del sistema por push: ${(err as Error).message}`);
    });
    const statusUrl = this.chat.panelUrl('/admin/service-status');
    const publishHint = '¿Afecta a los clientes? Publícalo en Estado del servicio';
    const text = `⚠️ ${title}\n${body}\n${this.chat.panelUrl('/admin/queues')}\n${publishHint}: ${statusUrl}`;
    await this.chat.send(text, 'system').catch((err: unknown) => {
      this.logger.warn(`Aviso del sistema por chat: ${(err as Error).message}`);
    });
    await this.platformAlerts
      .emailAdmins({
        kind: 'system',
        subject: `[TrasterOS] ${title}`,
        html: `<p>${problems.map(escapeHtml).join('<br>')}</p><p><a href="${escapeHtml(this.chat.panelUrl('/admin/queues'))}">Ver Sistema y colas</a></p><p><a href="${escapeHtml(statusUrl)}">${publishHint}</a></p>`,
        text: `${body}\n\n${this.chat.panelUrl('/admin/queues')}\n\n${publishHint}: ${statusUrl}`,
        fallbackToSuperadmins: true,
      })
      .catch((err: unknown) => {
        this.logger.warn(`Aviso del sistema por correo: ${(err as Error).message}`);
      });
  }
}

/** Las ejecuciones perdidas tienen una sola causa (el proceso parado): una frase. */
function oneLinePerCause(problems: SystemProblem[]): string[] {
  const missed = problems.filter((p) => p.missedTask);
  if (missed.length < 2) return problems.map((p) => p.message);
  return [
    ...problems.filter((p) => !p.missedTask).map((p) => p.message),
    `${missed.length} tareas no llegaron a ejecutarse porque el proceso estaba parado: ${missed
      .map((p) => p.missedTask)
      .join(', ')}.`,
  ];
}

/** «11/12, 09:00» en hora de España. */
function spanishTime(iso: string): string {
  return new Intl.DateTimeFormat('es-ES', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Madrid',
  }).format(new Date(iso));
}
