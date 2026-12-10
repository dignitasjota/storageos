import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';

import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { SuperAdminPushService } from '../push/super-admin-push.service';
import { QUEUE_BILLING } from '../queues/queues.module';
import { WORKERS_HEARTBEAT_KEY } from '../queues/workers-heartbeat.cron';

import { AdminOpsHealthService } from './admin-ops-health.service';
import { claimAlert } from './alert-state';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

/** A partir de cuánto retraso una tarea merece un aviso. */
const CRON_LATE_MS = 60 * 60 * 1000;
/** No se repite el aviso del mismo problema antes de este plazo. */
const REPEAT_MINUTES = 6 * 60;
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
    @InjectQueue(QUEUE_BILLING) private readonly queue: Queue,
  ) {}

  async check(now = new Date()): Promise<{ problems: string[] }> {
    const problems: string[] = [];
    try {
      if (!(await this.readHeartbeat())) {
        if (await this.claim('worker')) problems.push('El worker no da señales de vida.');
      }
    } catch (err) {
      this.logger.warn(`Redis: ${(err as Error).message}`);
      if (await this.claim('redis')) {
        problems.push(
          'Redis no responde: las colas están paradas y no se puede saber si el worker funciona.',
        );
      }
    }
    for (const cron of await this.ops.crons(now)) {
      const next = cron.nextRunAt ? new Date(cron.nextRunAt).getTime() : null;
      if (!cron.overdue || next === null || now.getTime() - next < CRON_LATE_MS) continue;
      if (await this.claim(cron.name)) {
        problems.push(`La tarea ${cron.name} lleva más de una hora atrasada.`);
      }
    }
    if (problems.length > 0) await this.notify(problems);
    return { problems };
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

  private claim(identifier: string): Promise<boolean> {
    return claimAlert(this.admin, 'system', identifier, REPEAT_MINUTES);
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
