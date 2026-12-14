import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminOpsHealthService } from './admin-ops-health.service';
import { AdminTodayService } from './admin-today.service';
import { alertSentWithin, claimAlert, markAlertSent } from './alert-state';
import { ChatAlertsService, oneLine } from './chat-alerts.service';

/** El mismo asunto no se repite antes de un día, aunque cambie. */
const REPEAT_MINUTES = 24 * 60;
/** Lo mismo, sin novedades, no se vuelve a avisar en este plazo. */
const SAME_STATE_MINUTES = 30 * 24 * 60;
const MAX_LINES = 15;

/** Un asunto (ticket, impago, dispositivos de un tenant) y cómo está ahora. */
interface WatchCandidate {
  subject: string;
  state: string;
  line: string;
}

/**
 * Avisa al momento de lo urgente que aparece en «Hoy»: un ticket urgente o
 * fuera de plazo, un impago o un cobro rechazado, un dispositivo de acceso sin
 * conexión, la IA caída o el último día de una remesa SEPA. Lo demás espera
 * al aviso diario. Solo avisa cuando hay novedad (el cliente vuelve a escribir,
 * sube la deuda, caen más dispositivos) y, como mucho, una vez al día por asunto.
 */
@Injectable()
export class TodayWatchService {
  private readonly logger = new Logger(TodayWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly today: AdminTodayService,
    private readonly chat: ChatAlertsService,
    private readonly ops: AdminOpsHealthService,
  ) {}

  async check(): Promise<{ lines: string[] }> {
    const settings = await this.admin.platformAlertSettings.findFirst();
    await this.forgetRecoveredDevices().catch((err: unknown) => {
      this.logger.warn(`Dispositivos recuperados: ${(err as Error).message}`);
    });
    if (settings && !settings.instantAlertsEnabled) return { lines: [] };

    const t = await this.today.getToday();
    const candidates: WatchCandidate[] = [
      ...t.openTickets
        .filter((k) => k.priority === 'urgent' || k.priority === 'high')
        .map((k) => ({
          subject: `ticket:${k.id}`,
          state: k.lastTenantMessageAt,
          line: `Ticket de ${oneLine(k.tenantName)}: ${oneLine(k.subject)}`,
        })),
      // Un ticket que se sale de plazo, sea de la prioridad que sea.
      ...t.openTickets
        .filter((k) => k.dueInHours < 0)
        .map((k) => ({
          subject: `ticket_late:${k.id}`,
          state: k.dueAt,
          line: `Fuera de plazo: ${oneLine(k.tenantName)}: ${oneLine(k.subject)}`,
        })),
      ...t.paymentFailures.map((p) => ({
        subject: `payment_failure:${p.tenantId}`,
        state: p.failedAt,
        line: `Cobro rechazado de ${oneLine(p.tenantName)}`,
      })),
      ...t.aiDown.map((a) => ({
        subject: `ai:${a.key}`,
        state: a.since,
        line: `IA con fallos: ${oneLine(a.label)}`,
      })),
      ...t.sepaRemittances
        .filter((r) => r.state === 'upload')
        .map((r) => ({
          subject: `sepa:${r.id}`,
          state: r.uploadDeadline,
          line: `Hoy es el último día para subir al banco la remesa ${oneLine(r.name)}`,
        })),
      ...t.pastDue.map((p) => ({
        subject: `past_due:${p.id}`,
        state: `${p.since ?? ''}|${p.owedPeriods ?? 0}|${p.owedAmount ?? 0}|${p.lastFailure?.failedAt ?? ''}`,
        line: `${oneLine(p.name)} tiene un pago pendiente`,
      })),
      ...t.devicesOffline.map((d) => ({
        subject: `device:${d.tenantId}`,
        state: String(d.count),
        line: `${oneLine(d.tenantName)}: ${
          d.count === 1
            ? '1 dispositivo de acceso sin conexión'
            : `${d.count} dispositivos de acceso sin conexión`
        }`,
      })),
    ];
    const lines: string[] = [];
    for (const c of candidates) {
      // Lo que no cabe en este aviso no se da por avisado: va en la siguiente pasada.
      if (lines.length >= MAX_LINES) break;
      const stateId = `${c.subject}@${c.state}`;
      // Ya se avisó de esto tal cual: no se repite cada día.
      if (await alertSentWithin(this.admin, 'today', stateId, SAME_STATE_MINUTES)) continue;
      // Hay novedad, pero el asunto ya avisó hace menos de un día: espera.
      if (!(await claimAlert(this.admin, 'today', c.subject, REPEAT_MINUTES))) continue;
      await markAlertSent(this.admin, 'today', stateId);
      lines.push(c.line);
    }
    if (lines.length > 0) await this.notify(lines);
    return { lines };
  }

  /**
   * Olvida el aviso de los dispositivos que han vuelto: si caen otra vez, es
   * una novedad (sin esto, la misma cifra no se repetía en 30 días). El «como
   * mucho una vez al día por asunto» se mantiene.
   */
  private async forgetRecoveredDevices(): Promise<void> {
    const down = await this.ops.devicesOffline(new Date());
    // Los estados que siguen siendo ciertos: de 1 a los que hay caídos ahora.
    const current = down.flatMap((d) =>
      Array.from({ length: d.count }, (_, i) => `device:${d.tenantId}@${i + 1}`),
    );
    await this.admin.securityAlertState.deleteMany({
      where: {
        kind: 'today',
        AND: [{ identifier: { startsWith: 'device:' } }, { identifier: { contains: '@' } }],
        NOT: { identifier: { in: current } },
      },
    });
  }

  private async notify(lines: string[]): Promise<void> {
    const title =
      lines.length === 1 ? 'Algo urgente en «Hoy»' : `${lines.length} urgentes en «Hoy»`;
    const body = lines.join('\n');
    await this.admin.superAdminNotification.create({
      data: { type: 'today.attention', title, body, link: '/admin/today' },
    });
    const text = `🔔 ${title}\n${body}\n${this.chat.panelUrl('/admin/today')}`;
    await this.chat.send(text, 'today').catch((err: unknown) => {
      this.logger.warn(`Aviso de «Hoy» por chat: ${(err as Error).message}`);
    });
  }
}
