import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  type AdminAlertChannelsOff,
  ADMIN_CRITICAL_PUSH_TYPES,
  ADMIN_PUSH_ALERT_TYPES,
  isAlertChannelOn,
  isInQuietHours,
  isSuperAdminPushType,
  parseAlertChannelsOff,
  type PushSubscribeInput,
} from '@storageos/shared';

import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PushService, type PushPayload } from './push.service';

/** Solo se envían los avisos recientes: tras un corte no llega un aluvión de antiguos. */
const MAX_AGE_MINUTES = 60;
/** Con más avisos pendientes a la vez, uno solo con el recuento. */
const GROUP_FROM = 4;
/** Con horas de silencio, lo retenido sale al terminar (como mucho un día después). */
const MAX_AGE_WITH_QUIET_MINUTES = 25 * 60;

interface PendingRow {
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  recipient_id: string | null;
}

/**
 * Push para el super admin (panel admin instalado como app). Las suscripciones
 * van en una tabla global (el super admin no es de ningún tenant). Los avisos
 * salen del feed `super_admin_notifications`: una tarea los reclama cada
 * minuto, así entra cualquier aviso venga de donde venga.
 */
@Injectable()
export class SuperAdminPushService {
  private readonly logger = new Logger(SuperAdminPushService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly push: PushService,
  ) {}

  getPublicKey(): string | null {
    return this.push.getPublicKey();
  }

  async subscribe(superAdminId: string, input: PushSubscribeInput): Promise<void> {
    // El endpoint es del navegador: si otro super admin lo tenía (mismo
    // ordenador), pasa a quien lo activa ahora.
    await this.admin.superAdminPushSubscription.upsert({
      where: { endpoint: input.endpoint },
      create: {
        superAdminId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
      },
      update: { superAdminId, p256dh: input.keys.p256dh, auth: input.keys.auth },
    });
  }

  async unsubscribe(superAdminId: string, endpoint: string): Promise<void> {
    await this.admin.superAdminPushSubscription.deleteMany({ where: { superAdminId, endpoint } });
  }

  async isSubscribed(superAdminId: string, endpoint: string): Promise<boolean> {
    return (
      (await this.admin.superAdminPushSubscription.count({ where: { superAdminId, endpoint } })) > 0
    );
  }

  /**
   * Reclama los avisos aún sin enviar (de la última hora) y manda los que piden
   * actuar a cada super admin activo con el push activado. El reclamo es
   * atómico: con varias réplicas, cada aviso sale una sola vez. En horas de
   * silencio solo salen los críticos y los personales; el resto espera.
   */
  async sendPending(now = new Date()): Promise<{ notifications: number; sent: number }> {
    // Modo recuperación: no se reclama ningún aviso (`pushed_at` quedaría marcado sin enviar).
    if (recoveryBlocksExternal()) return { notifications: 0, sent: 0 };
    if (!this.push.getPublicKey()) return { notifications: 0, sent: 0 };
    const { channelsOff, quiet, quietEnabled } = await this.preferences(now);
    const maxAge = quietEnabled ? MAX_AGE_WITH_QUIET_MINUTES : MAX_AGE_MINUTES;
    const onlyUrgent = quiet
      ? Prisma.sql`AND (recipient_id IS NOT NULL OR type = ANY(${ADMIN_CRITICAL_PUSH_TYPES}))`
      : Prisma.empty;
    const rows = await this.admin.$queryRaw<PendingRow[]>`
      UPDATE super_admin_notifications
         SET pushed_at = now()
       WHERE pushed_at IS NULL
         AND created_at > now() - make_interval(mins => ${maxAge}::int)
         ${onlyUrgent}
      RETURNING type, title, body, link, recipient_id`;
    const relevant = rows.filter((r) => {
      if (!isSuperAdminPushType(r.type)) return false;
      const alert = ADMIN_PUSH_ALERT_TYPES[r.type];
      // Desmarcado en la tabla de canales: se queda solo en la campana.
      return r.recipient_id || !alert || isAlertChannelOn(channelsOff, alert, 'push');
    });
    if (relevant.length === 0) return { notifications: 0, sent: 0 };

    const subs = await this.admin.superAdminPushSubscription.findMany({
      where: { superAdmin: { isActive: true } },
      include: { superAdmin: { select: { role: true } } },
    });
    if (subs.length === 0) return { notifications: relevant.length, sent: 0 };

    let sent = 0;
    let teamDevices = 0;
    let teamSent = 0;
    const gone = new Set<string>();
    for (const sub of subs) {
      // Los avisos personales solo a su destinatario; los del equipo, a quien
      // no es comercial (un comercial solo recibe los suyos).
      const isSales = sub.superAdmin.role === 'sales';
      const mine = relevant.filter((r) =>
        r.recipient_id ? r.recipient_id === sub.superAdminId : !isSales,
      );
      if (!isSales && mine.length > 0) teamDevices += 1;
      for (const payload of this.payloads(mine, isSales)) {
        if (gone.has(sub.id)) break;
        const result = await this.push.sendOne(sub, payload);
        if (result === 'sent') {
          sent += 1;
          if (!isSales) teamSent += 1;
        }
        if (result === 'gone') gone.add(sub.id);
      }
    }
    if (gone.size > 0) {
      await this.admin.superAdminPushSubscription.deleteMany({ where: { id: { in: [...gone] } } });
    }
    if (teamDevices > 0) {
      for (const r of relevant) {
        const alert = ADMIN_PUSH_ALERT_TYPES[r.type];
        if (alert && !r.recipient_id) await this.record(alert, r.title, teamSent > 0);
      }
    }
    if (sent > 0) this.logger.log(`[super-admin-push] ${sent} avisos enviados`);
    return { notifications: relevant.length, sent };
  }

  /** Manda una prueba a los móviles del equipo (no a los comerciales). */
  async sendTest(authorName: string | null = null): Promise<{ devices: number; sent: number }> {
    if (!this.push.getPublicKey()) return { devices: 0, sent: 0 };
    const subs = await this.admin.superAdminPushSubscription.findMany({
      where: { superAdmin: { isActive: true, role: { not: 'sales' } } },
    });
    let sent = 0;
    for (const sub of subs) {
      const result = await this.push.sendOne(sub, {
        title: 'Prueba de TrasterOS',
        body: 'Los avisos del panel admin llegan a este dispositivo.',
        url: '/admin/platform-alerts',
      });
      if (result === 'sent') sent += 1;
      if (result === 'gone') {
        await this.admin.superAdminPushSubscription.deleteMany({ where: { id: sub.id } });
      }
    }
    if (subs.length > 0) await this.record('test', 'Prueba de TrasterOS', sent > 0, authorName);
    return { devices: subs.length, sent };
  }

  private async preferences(
    now: Date,
  ): Promise<{ channelsOff: AdminAlertChannelsOff; quiet: boolean; quietEnabled: boolean }> {
    try {
      const row = await this.admin.platformAlertSettings.findFirst({
        select: { channelsOff: true, quietEnabled: true, quietStart: true, quietEnd: true },
      });
      const hours = {
        enabled: row?.quietEnabled ?? false,
        start: row?.quietStart ?? '22:00',
        end: row?.quietEnd ?? '08:00',
      };
      return {
        channelsOff: parseAlertChannelsOff(row?.channelsOff),
        quiet: isInQuietHours(now, hours),
        quietEnabled: hours.enabled,
      };
    } catch (err) {
      // Sin poder leer los ajustes se envía todo: mejor de más que de menos.
      this.logger.warn(`[super-admin-push] ajustes: ${(err as Error).message}`);
      return { channelsOff: {}, quiet: false, quietEnabled: false };
    }
  }

  /** Anota el envío en el historial de avisos. Nunca rompe el envío. */
  private async record(
    kind: string,
    summary: string,
    ok: boolean,
    authorName: string | null = null,
  ): Promise<void> {
    try {
      await this.admin.platformAlertLog.create({
        data: {
          channel: 'push',
          kind,
          ok,
          summary: summary.slice(0, 500),
          error: ok ? null : 'Ningún dispositivo ha aceptado el aviso.',
          authorName,
        },
      });
    } catch (err) {
      this.logger.warn(`[super-admin-push] historial: ${(err as Error).message}`);
    }
  }

  /** Con muchos avisos a la vez, uno solo con el recuento. */
  private payloads(rows: PendingRow[], sales: boolean): PushPayload[] {
    if (rows.length === 0) return [];
    const feed = sales ? '/admin/sales/notifications' : '/admin/notifications';
    if (rows.length >= GROUP_FROM) {
      return [
        {
          title: `${rows.length} avisos nuevos en TrasterOS`,
          body: rows
            .slice(0, 3)
            .map((r) => r.title)
            .join(' · '),
          url: feed,
        },
      ];
    }
    return rows.map((r) => ({
      title: r.title,
      ...(r.body ? { body: r.body } : {}),
      url: r.link ?? feed,
    }));
  }
}
