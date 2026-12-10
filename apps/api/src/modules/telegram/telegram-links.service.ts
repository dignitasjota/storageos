import { randomBytes } from 'node:crypto';

import { InjectQueue } from '@nestjs/bullmq';
import {
  BadGatewayException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  NOTICE_GROUP_INFO,
  NOTICE_GROUPS,
  resolveNoticePrefs,
  type MyTelegramDto,
  type TelegramLinkDto,
  type TenantTelegramDto,
  type UpdateNoticePrefsInput,
  type UpdateTenantTelegramInput,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { tenantHasFeature } from '../../common/tenant-features';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { QUEUE_TELEGRAM } from '../queues/queue-names';

import { TelegramBotService } from './telegram-bot.service';
import { noticeTelegramConnected, noticeTelegramDisconnected } from './telegram-disconnected';
import { TelegramClient } from './telegram.client';

import type { RequestMeta } from '../auth/auth.service';
import type { Prisma } from '@storageos/database';

const LINK_TTL_SECONDS = 15 * 60;
const linkKey = (token: string) => `telegram:link:${token}`;

/** A quién enlaza un código: una persona o (sin `userId`) el grupo del equipo. */
interface LinkTicket {
  tenantId: string;
  userId: string | null;
  /** Quién pidió el enlace (queda en el registro de actividad). */
  createdBy: string;
}

interface RedisLike {
  set(key: string, value: string, mode: 'EX', ttl: number, nx?: 'NX'): Promise<unknown>;
  get(key: string): Promise<string | null>;
  getdel(key: string): Promise<string | null>;
}

/** Ajustes del negocio y vinculación de chats. */
@Injectable()
export class TelegramLinksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly bot: TelegramBotService,
    private readonly client: TelegramClient,
    @InjectQueue(QUEUE_TELEGRAM) private readonly queue: Queue,
  ) {}

  private async redis(): Promise<RedisLike> {
    return (await this.queue.client) as unknown as RedisLike;
  }

  async tenantSettings(tenantId: string): Promise<TenantTelegramDto> {
    const [bot, data] = await Promise.all([
      this.bot.active(),
      this.prisma.withTenant(
        (tx) =>
          Promise.all([
            tx.tenant.findUniqueOrThrow({
              where: { id: tenantId },
              select: { telegramEnabled: true, telegramDetail: true },
            }),
            tx.telegramChat.findMany({ where: { tenantId } }),
            tx.user.findMany({
              where: { tenantId, isActive: true },
              select: { id: true, fullName: true },
              orderBy: { fullName: 'asc' },
            }),
          ]),
        tenantId,
      ),
    ]);
    const [tenant, chats, users] = data;
    const group = chats.find((c) => !c.userId);
    const linked = new Set(chats.map((c) => c.userId));
    const prefs = resolveNoticePrefs(group?.prefs, 'telegram');
    return {
      available: bot !== null,
      enabled: tenant.telegramEnabled,
      detail: tenant.telegramDetail,
      group: group
        ? {
            title: group.title ?? 'Grupo del equipo',
            linkedAt: group.createdAt.toISOString(),
            prefs: NOTICE_GROUPS.map((g) => ({
              key: g,
              label: NOTICE_GROUP_INFO[g].label,
              description: NOTICE_GROUP_INFO[g].description,
              push: false,
              telegram: prefs[g],
            })),
          }
        : null,
      members: users.map((u) => ({ userId: u.id, name: u.fullName, linked: linked.has(u.id) })),
    };
  }

  async updateTenant(
    tenantId: string,
    userId: string,
    input: UpdateTenantTelegramInput,
    meta: RequestMeta,
  ): Promise<TenantTelegramDto> {
    if (input.enabled) {
      await this.assertFeature(tenantId);
      await this.requireBot();
    }
    await this.prisma.withTenant(
      (tx) =>
        tx.tenant.update({
          where: { id: tenantId },
          data: {
            ...(input.enabled !== undefined ? { telegramEnabled: input.enabled } : {}),
            ...(input.detail !== undefined ? { telegramDetail: input.detail } : {}),
          },
        }),
      tenantId,
    );
    await this.audit.write({
      tenantId,
      userId,
      action: 'tenant.telegram_settings_changed',
      entityType: 'Tenant',
      entityId: tenantId,
      changes: input,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.tenantSettings(tenantId);
  }

  async updateGroupPrefs(
    tenantId: string,
    toggles: NonNullable<UpdateNoticePrefsInput['telegram']>,
  ): Promise<TenantTelegramDto> {
    await this.prisma.withTenant(async (tx) => {
      const group = await tx.telegramChat.findFirst({ where: { tenantId, userId: null } });
      if (!group) throw new NotFoundException('No hay ningún grupo conectado');
      const stored = (group.prefs ?? {}) as { telegram?: Record<string, boolean> };
      await tx.telegramChat.update({
        where: { id: group.id },
        data: { prefs: { telegram: { ...stored.telegram, ...toggles } } as Prisma.InputJsonValue },
      });
    }, tenantId);
    return this.tenantSettings(tenantId);
  }

  async unlinkGroup(tenantId: string, actorId: string): Promise<void> {
    const { count } = await this.prisma.withTenant(
      (tx) => tx.telegramChat.deleteMany({ where: { tenantId, userId: null } }),
      tenantId,
    );
    if (count > 0) await this.trace(tenantId, actorId, 'tenant.telegram_group_unlinked');
  }

  async mine(tenantId: string, userId: string): Promise<MyTelegramDto> {
    const [available, chat] = await Promise.all([
      this.isAvailable(tenantId),
      this.prisma.withTenant(
        (tx) => tx.telegramChat.findFirst({ where: { tenantId, userId } }),
        tenantId,
      ),
    ]);
    return {
      available,
      linked: chat !== null,
      ...(chat
        ? { chat: { name: chat.title ?? 'Chat', linkedAt: chat.createdAt.toISOString() } }
        : {}),
    };
  }

  /** «Enviarme una prueba»: se manda en el momento para poder decir si ha fallado. */
  async testMine(tenantId: string, userId: string): Promise<void> {
    const bot = await this.requireBot();
    if (!(await this.isAvailable(tenantId))) {
      throw new ConflictException({
        code: 'telegram_disabled',
        message: 'El negocio tiene los avisos por Telegram apagados.',
      });
    }
    const chat = await this.prisma.withTenant(
      (tx) => tx.telegramChat.findFirst({ where: { tenantId, userId } }),
      tenantId,
    );
    if (!chat) {
      throw new ConflictException({
        code: 'telegram_not_linked',
        message: 'Conecta antes tu Telegram.',
      });
    }
    try {
      await this.client.send(bot.token, {
        chatId: chat.chatId,
        text: 'Prueba de TrasterOS: tus avisos llegan aquí.',
      });
    } catch {
      throw new BadGatewayException({
        code: 'telegram_send_failed',
        message:
          'Telegram no ha aceptado el mensaje. Si has bloqueado el bot, desconéctalo y vuelve a conectarlo.',
      });
    }
  }

  /** `/hoy` como mucho una vez cada pocos segundos por chat. */
  async claimToday(chatId: string): Promise<boolean> {
    const set = await (await this.redis()).set(`telegram:today:${chatId}`, '1', 'EX', 20, 'NX');
    return set !== null;
  }

  async unlinkMine(tenantId: string, userId: string): Promise<void> {
    const { count } = await this.prisma.withTenant(
      (tx) => tx.telegramChat.deleteMany({ where: { tenantId, userId } }),
      tenantId,
    );
    if (count > 0) await this.trace(tenantId, userId, 'user.telegram_unlinked');
  }

  /** Enlace que abre el bot: en privado (persona) o para elegir un grupo. */
  async createLink(
    tenantId: string,
    userId: string | null,
    createdBy: string,
  ): Promise<TelegramLinkDto> {
    await this.assertFeature(tenantId);
    const bot = await this.requireBot();
    const tenant = await this.admin.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { telegramEnabled: true },
    });
    if (!tenant.telegramEnabled) {
      throw new ConflictException({
        code: 'telegram_disabled',
        message: 'El negocio tiene los avisos por Telegram apagados.',
      });
    }
    const token = randomBytes(24).toString('base64url');
    const ticket: LinkTicket = { tenantId, userId, createdBy };
    await (await this.redis()).set(linkKey(token), JSON.stringify(ticket), 'EX', LINK_TTL_SECONDS);
    const param = userId ? 'start' : 'startgroup';
    return { url: `https://t.me/${bot.username}?${param}=${token}` };
  }

  /**
   * El bot ha recibido `/start <código>`. Devuelve lo que hay que contestar en
   * ese chat. El código vale una vez y solo para el tipo de chat que toca
   * (abrirlo en el que no es no lo gasta).
   */
  async redeem(
    token: string,
    chat: { id: string; isGroup: boolean; title: string },
  ): Promise<string> {
    const expired = 'Ese enlace ya no vale. Pide uno nuevo desde TrasterOS.';
    const redis = await this.redis();
    const peek = await redis.get(linkKey(token));
    if (!peek) return expired;
    const { userId: forUser } = JSON.parse(peek) as LinkTicket;
    if ((forUser === null) !== chat.isGroup) {
      return forUser
        ? 'Ese enlace es para tu chat personal: ábrelo sin elegir un grupo.'
        : 'Ese enlace es para un grupo: ábrelo y elige el grupo de tu equipo.';
    }
    const raw = await redis.getdel(linkKey(token));
    if (!raw) return expired;
    const { tenantId, userId, createdBy } = JSON.parse(raw) as LinkTicket;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    if (!tenant) return expired;
    await this.prisma.withTenant(async (tx) => {
      // Reconectar no cambia lo que se había elegido.
      const previous = await tx.telegramChat.findFirst({
        where: { tenantId, userId },
        select: { prefs: true },
      });
      // Sustituye la conexión anterior de esa persona (o el grupo anterior) y
      // lo que ese chat tuviera ya en este negocio.
      await tx.telegramChat.deleteMany({
        where: { tenantId, OR: [{ userId }, { chatId: chat.id }] },
      });
      await tx.telegramChat.create({
        data: {
          tenantId,
          userId,
          chatId: chat.id,
          title: chat.title.slice(0, 120),
          ...(previous?.prefs ? { prefs: previous.prefs as Prisma.InputJsonValue } : {}),
        },
      });
    }, tenantId);
    await noticeTelegramConnected(this.admin, {
      tenantId,
      userId,
      title: chat.title.slice(0, 120),
    });
    await this.trace(
      tenantId,
      createdBy,
      userId ? 'user.telegram_linked' : 'tenant.telegram_group_linked',
      { chat: chat.title.slice(0, 120) },
    );
    return userId
      ? `Listo. Aquí te llegarán tus avisos de ${tenant.name}. Elige cuáles en TrasterOS → Perfil → Avisos. Escribe /hoy para ver lo pendiente y /stop para dejar de recibirlos.`
      : `Listo. Este grupo recibirá los avisos de ${tenant.name}. Elige cuáles en TrasterOS → Configuración → Avisos por Telegram. Con /hoy se ve lo pendiente.`;
  }

  /** `/stop`, bot bloqueado o expulsado: el chat deja de recibir de todos los negocios. */
  async forgetChat(chatId: string, reason: 'blocked' | 'stopped'): Promise<number> {
    const chats = await this.admin.telegramChat.findMany({
      where: { chatId },
      select: { id: true, tenantId: true, userId: true },
    });
    if (chats.length === 0) return 0;
    await this.admin.telegramChat.deleteMany({ where: { id: { in: chats.map((c) => c.id) } } });
    // Quien escribe /stop en su propio chat ya lo sabe.
    await noticeTelegramDisconnected(
      this.admin,
      chats.filter((c) => reason === 'blocked' || !c.userId),
      reason,
    );
    return chats.length;
  }

  /** Un grupo pasa a supergrupo y Telegram le cambia el identificador. */
  async moveChat(from: string, to: string): Promise<void> {
    // Solo grupos: un chat personal nunca cambia de identificador.
    if (!to.startsWith('-')) return;
    await this.admin.telegramChat.updateMany({
      where: { chatId: from, userId: null },
      data: { chatId: to },
    });
  }

  /** Telegram repite una actualización si tarda la respuesta: solo se atiende una vez. */
  async firstTimeSeen(updateId: number): Promise<boolean> {
    const set = await (
      await this.redis()
    ).set(`telegram:update:${updateId}`, '1', 'EX', 3600, 'NX');
    return set !== null;
  }

  private async trace(
    tenantId: string,
    userId: string,
    action: string,
    changes?: Record<string, string>,
  ): Promise<void> {
    await this.audit.write({
      tenantId,
      userId,
      action,
      entityType: 'Tenant',
      entityId: tenantId,
      ...(changes ? { changes } : {}),
    });
  }

  private async isAvailable(tenantId: string): Promise<boolean> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { telegramEnabled: true },
    });
    if (!tenant?.telegramEnabled) return false;
    if (!(await tenantHasFeature(this.admin, tenantId, 'telegram_alerts'))) return false;
    return (await this.bot.active()) !== null;
  }

  private async assertFeature(tenantId: string): Promise<void> {
    if (await tenantHasFeature(this.admin, tenantId, 'telegram_alerts')) return;
    throw new ConflictException({
      code: 'feature_not_in_plan',
      message: 'Los avisos por Telegram no están en tu plan.',
    });
  }

  private async requireBot() {
    const bot = await this.bot.active();
    if (bot) return bot;
    throw new ConflictException({
      code: 'telegram_not_available',
      message: 'Los avisos por Telegram aún no están disponibles.',
    });
  }
}
