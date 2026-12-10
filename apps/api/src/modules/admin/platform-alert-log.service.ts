import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import type { PlatformAlertLogDto } from '@storageos/shared';

type Channel = PlatformAlertLogDto['channel'];

/** Estado en `security_alert_states` de un canal que está fallando. */
export const CHANNEL_DOWN_KIND = 'alert_channel';
/** Mientras siga fallando, se recuerda cada tanto. */
const CHANNEL_REMINDER_DAYS = 7;

const CHANNEL_NAMES: Record<Channel, string> = {
  email: 'correo',
  telegram: 'Telegram',
  slack: 'Slack',
};

/** Historial de los avisos al administrador (email y chat). */
@Injectable()
export class PlatformAlertLogService {
  private readonly logger = new Logger(PlatformAlertLogService.name);

  constructor(private readonly admin: PrismaAdminService) {}

  /** Best-effort: un fallo al anotar nunca rompe el envío. */
  async record(args: {
    channel: Channel;
    kind: string;
    ok: boolean;
    summary: string;
    error?: string | null;
    /** La dirección de correo a la que iba (los chats son uno por canal). */
    target?: string;
  }): Promise<void> {
    await this.trackChannel(args).catch((err: unknown) => {
      this.logger.warn(`Estado del canal de avisos: ${err instanceof Error ? err.message : err}`);
    });
    try {
      await this.admin.platformAlertLog.create({
        data: {
          channel: args.channel,
          kind: args.kind,
          ok: args.ok,
          summary: args.summary.slice(0, 500),
          error: args.error?.slice(0, 500) ?? null,
        },
      });
    } catch (err) {
      this.logger.warn(`No se pudo anotar el aviso: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Un canal que no entrega se dice en el panel (y de ahí al móvil): una vez por
   * episodio, con el motivo real. Cuando vuelve a entregar se olvida, así que
   * una recaída avisa otra vez.
   */
  private async trackChannel(args: {
    channel: Channel;
    ok: boolean;
    error?: string | null;
    target?: string;
  }): Promise<void> {
    if (args.channel === 'email' && !args.target) return;
    const identifier = channelIdentifier(args.channel, args.target);
    if (args.ok) {
      await this.admin.securityAlertState.deleteMany({
        where: { kind: CHANNEL_DOWN_KIND, identifier },
      });
      return;
    }
    const fresh = await this.admin.$queryRaw<Array<{ kind: string }>>`
      INSERT INTO security_alert_states (kind, identifier, last_sent_at)
      VALUES (${CHANNEL_DOWN_KIND}, ${identifier}, now())
      ON CONFLICT (kind, identifier) DO UPDATE SET last_sent_at = now()
      WHERE security_alert_states.last_sent_at
        < now() - make_interval(days => ${CHANNEL_REMINDER_DAYS}::int)
      RETURNING kind`;
    if (fresh.length === 0) return;
    const where = args.channel === 'email' ? ` a ${args.target}` : '';
    await this.admin.superAdminNotification.create({
      data: {
        type: 'alerts.channel_failed',
        title: `Tus avisos por ${CHANNEL_NAMES[args.channel]}${where} no están llegando`,
        body: (args.error ?? 'El envío ha fallado.').slice(0, 500),
        link: '/admin/platform-alerts',
      },
    });
  }

  /** Olvida que un canal fallaba (se ha quitado o cambiado). */
  async forgetChannel(channel: 'telegram' | 'slack'): Promise<void> {
    await this.admin.securityAlertState.deleteMany({
      where: { kind: CHANNEL_DOWN_KIND, identifier: channelIdentifier(channel) },
    });
  }

  async list(limit = 100): Promise<PlatformAlertLogDto[]> {
    const rows = await this.admin.platformAlertLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
    return rows.map((r) => ({
      id: r.id,
      channel: r.channel as Channel,
      kind: r.kind,
      ok: r.ok,
      error: r.error,
      summary: r.summary,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}

function channelIdentifier(channel: Channel, target?: string): string {
  return channel === 'email' ? `email:${target ?? ''}` : channel;
}
