import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isStaffPushType, STAFF_PUSH_TYPES, wantsNotice, Permissions } from '@storageos/shared';
import { Queue } from 'bullmq';

import {
  noticeSilencedByTenant,
  shouldReceiveNotice,
  STAFF_NOTICE_USER_SELECT,
} from '../../common/staff-notice-recipient';
import { tenantHasFeature } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { JOB_TELEGRAM_SEND, QUEUE_TELEGRAM } from '../queues/queue-names';

import { TelegramBotService } from './telegram-bot.service';

import type { Env } from '../../config/env.schema';

export interface TelegramNotice {
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
  facilityId?: string | null;
  userId?: string | null;
}

export interface TelegramSendJobData {
  tenantId: string;
  /** Fila de `telegram_chats`: si se desconecta antes de enviar, no se envía. */
  chatRowId: string;
  text: string;
  url: string;
  /** Cuándo se generó: lo muy viejo ya no se envía. */
  createdAt?: number;
  /** Veces aplazado porque Telegram pedía esperar. */
  deferrals?: number;
}

/** El texto lleva nombres: no se queda en Redis más de lo necesario. */
export const TELEGRAM_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 15_000 },
  removeOnComplete: { age: 60 * 60, count: 200 },
  removeOnFail: { age: 24 * 60 * 60, count: 500 },
};

/**
 * Qué chats reciben cada aviso del panel. `audience`:
 * - `all`: las personas que lo quieren y, si no es personal, el grupo;
 * - `people`: solo personas (copias por usuario de un aviso de varios);
 * - `group`: solo el grupo (una vez, aunque el aviso se copie a cada persona).
 */
export type TelegramAudience = 'all' | 'people' | 'group';

@Injectable()
export class TelegramDispatchService {
  private readonly logger = new Logger(TelegramDispatchService.name);
  private readonly webBase: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly bot: TelegramBotService,
    @InjectQueue(QUEUE_TELEGRAM) private readonly queue: Queue,
    config: ConfigService<Env, true>,
  ) {
    this.webBase = config.get('WEB_BASE_URL', { infer: true }).replace(/\/$/, '');
  }

  async sendNotice(
    tenantId: string,
    notice: TelegramNotice,
    audience: TelegramAudience = 'all',
  ): Promise<void> {
    if (!isStaffPushType(notice.type)) return;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        name: true,
        status: true,
        deletedAt: true,
        telegramEnabled: true,
        telegramDetail: true,
      },
    });
    if (!tenant?.telegramEnabled || noticeSilencedByTenant(tenant, notice.type)) return;
    const chats = await this.prisma.withTenant(
      (tx) =>
        tx.telegramChat.findMany({
          where: { tenantId },
          include: { user: { select: { ...STAFF_NOTICE_USER_SELECT, isActive: true } } },
        }),
      tenantId,
    );
    const targets = chats.filter((chat) => {
      if (!chat.userId) {
        // El grupo del equipo no recibe avisos personales.
        if (audience === 'people' || notice.userId) return false;
        return wantsNotice(chat.prefs, 'telegram', notice.type, Permissions);
      }
      if (audience === 'group' || !chat.user?.isActive) return false;
      return shouldReceiveNotice(chat.userId, chat.user, notice, 'telegram');
    });
    if (targets.length === 0) return;
    if (!(await this.bot.active())) return;
    if (!(await tenantHasFeature(this.admin, tenantId, 'telegram_alerts'))) return;

    const lines = tenant.telegramDetail
      ? [tenant.name, notice.title, notice.body ?? '']
      : [tenant.name, STAFF_PUSH_TYPES[notice.type]!];
    const text = lines.filter(Boolean).join('\n').slice(0, 3500);
    const url = `${this.webBase}${notice.link ?? '/notifications'}`;
    const createdAt = Date.now();
    await this.queue.addBulk(
      targets.map((chat) => ({
        name: JOB_TELEGRAM_SEND,
        data: { tenantId, chatRowId: chat.id, text, url, createdAt } satisfies TelegramSendJobData,
        opts: TELEGRAM_JOB_OPTIONS,
      })),
    );
  }

  /** Envía sin romper a quien crea el aviso. */
  dispatch(tenantId: string, notice: TelegramNotice, audience: TelegramAudience = 'all'): void {
    void this.sendNotice(tenantId, notice, audience).catch((err) =>
      this.logger.warn(`[telegram] ${notice.type}: ${(err as Error).message}`),
    );
  }
}
