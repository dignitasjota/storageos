import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';

import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { SuperAdminPushService } from '../push/super-admin-push.service';
import { QUEUE_BILLING } from '../queues/queues.module';
import { WORKERS_HEARTBEAT_KEY } from '../queues/workers-heartbeat.cron';

import { AdminOpsHealthService } from './admin-ops-health.service';
import { loadDeliveryPrefs, reminderMinutes } from './alert-delivery';
import { openIncident } from './alert-incidents';
import { AlertResolvedService } from './alert-resolved.service';
import { claimAlert } from './alert-state';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

/** A partir de cuánto retraso una tarea merece un aviso. */
const CRON_LATE_MS = 60 * 60 * 1000;
/** Por defecto, no se repite el aviso del mismo problema antes de este plazo. */
const REPEAT_HOURS = 6;
/** Con Redis caído, `get` se queda esperando: pasado esto, se da por caído. */
const REDIS_TIMEOUT_MS = 5_000;

/**
 * Avisa por los canales del super admin si el worker no late, Redis no responde
 * o una tarea lleva más de una hora atrasada. Corre en el API y no depende del
 * worker para nada: el push sale desde aquí y, sin emails en Alertas, el correo
 * va a los super admins.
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
  ) {}

  async check(now = new Date()): Promise<{ problems: string[] }> {
    /** Todo lo que está mal ahora, se avise o no en esta pasada. */
    const present: { id: string; title: string; message: string }[] = [];
    let redisDown = false;
    try {
      if (!(await this.readHeartbeat())) {
        present.push({
          id: 'worker',
          title: 'El worker no da señales de vida',
          message: 'El worker no da señales de vida.',
        });
      }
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
    for (const cron of await this.ops.crons(now)) {
      const next = cron.nextRunAt ? new Date(cron.nextRunAt).getTime() : null;
      if (!cron.overdue || next === null || now.getTime() - next < CRON_LATE_MS) continue;
      present.push({
        id: cron.name,
        title: `La tarea ${cron.name} está atrasada`,
        message: `La tarea ${cron.name} lleva más de una hora atrasada.`,
      });
    }

    // Es crítico: aunque se hayan quitado los recordatorios, se repite.
    const { reminderHours } = await loadDeliveryPrefs(this.admin);
    const repeat = reminderMinutes(reminderHours, REPEAT_HOURS) || REPEAT_HOURS * 60;
    const problems: string[] = [];
    for (const p of present) {
      await openIncident(this.admin, {
        key: `system:${p.id}`,
        alertType: 'system',
        title: p.title,
      });
      if (await claimAlert(this.admin, 'system', p.id, repeat)) problems.push(p.message);
    }
    if (problems.length > 0) await this.notify(problems);
    await this.closeRecovered(
      present.map((p) => `system:${p.id}`),
      redisDown,
      now,
    );
    return { problems };
  }

  private async closeRecovered(present: string[], redisDown: boolean, now: Date): Promise<void> {
    const gone = await this.admin.platformAlertIncident.findMany({
      where: { alertType: 'system', key: { notIn: present } },
      select: { key: true },
    });
    for (const { key } of gone) {
      // Sin Redis no se sabe si el worker ha vuelto.
      if (redisDown && key === 'system:worker') continue;
      await this.resolved.resolve(key, '/admin/queues', now);
      // Si vuelve a caerse, es otro problema: que avise sin esperar.
      await this.admin.securityAlertState.deleteMany({
        where: { kind: 'system', identifier: key.slice('system:'.length) },
      });
    }
  }

  private async readHeartbeat(): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('sin respuesta')), REDIS_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        (async () => (await this.queue.client).get(WORKERS_HEARTBEAT_KEY))(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async notify(problems: string[]): Promise<void> {
    const title = 'Hay que revisar el sistema';
    const body = problems.join('\n');
    await this.admin.superAdminNotification.create({
      data: { type: 'system.attention', title, body, link: '/admin/queues' },
    });
    // Al móvil ya, sin esperar a ninguna tarea: la que envía los push puede
    // estar en el proceso que se ha caído.
    await this.push.sendPending().catch((err: unknown) => {
      this.logger.warn(`Aviso del sistema por push: ${(err as Error).message}`);
    });
    const text = `⚠️ ${title}\n${body}\n${this.chat.panelUrl('/admin/queues')}`;
    await this.chat.send(text, 'system').catch((err: unknown) => {
      this.logger.warn(`Aviso del sistema por chat: ${(err as Error).message}`);
    });
    await this.platformAlerts
      .emailAdmins({
        kind: 'system',
        subject: `[TrasterOS] ${title}`,
        html: `<p>${problems.map(escapeHtml).join('<br>')}</p><p><a href="${escapeHtml(this.chat.panelUrl('/admin/queues'))}">Ver Sistema y colas</a></p>`,
        text: `${body}\n\n${this.chat.panelUrl('/admin/queues')}`,
        fallbackToSuperadmins: true,
      })
      .catch((err: unknown) => {
        this.logger.warn(`Aviso del sistema por correo: ${(err as Error).message}`);
      });
  }
}
