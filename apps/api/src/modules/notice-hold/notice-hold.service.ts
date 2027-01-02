import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import {
  IMMEDIATE_NOTICE_TYPES,
  NOTICE_GROUPING_MINUTES,
  quietMinutesLeft,
  resolveNoticeDelivery,
  type NoticeChannel,
} from '@storageos/shared';
import { Queue } from 'bullmq';

import { QUEUE_TELEGRAM } from '../queues/queue-names';

/** Un aviso del panel esperando a salir. */
export interface HeldNotice {
  type: string;
  title: string;
  body?: string | null | undefined;
  link?: string | null | undefined;
  facilityId?: string | null | undefined;
  userId?: string | null | undefined;
  /** Envíos ya fallidos de este aviso. */
  attempts?: number | undefined;
}

export interface HeldBatch {
  channel: NoticeChannel;
  tenantId: string;
  userId: string;
  notices: HeldNotice[];
}

const DUE_KEY = 'notice:due';
/** Como mucho se guardan los últimos; el resto está en la campana. */
const MAX_HELD = 50;
const MAX_ATTEMPTS = 5;
/** Si nadie los recoge (worker parado), se olvidan: la campana los tiene. */
const HELD_TTL_MS = 48 * 60 * 60 * 1000;

const listKey = (member: string) => `notice:held:${member}`;
const burstKey = (member: string) => `notice:burst:${member}`;
const memberOf = (channel: NoticeChannel, tenantId: string, userId: string) =>
  `${channel}|${tenantId}|${userId}`;

interface RedisMulti {
  lrange(key: string, start: number, stop: number): RedisMulti;
  del(key: string): RedisMulti;
  exec(): Promise<[Error | null, unknown][] | null>;
}

interface RedisLike {
  set(key: string, value: string, mode: 'PX', ttl: number, nx?: 'NX'): Promise<unknown>;
  pttl(key: string): Promise<number>;
  rpush(key: string, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  pexpire(key: string, ttl: number): Promise<unknown>;
  zadd(key: string, nx: 'NX', score: number, member: string): Promise<unknown>;
  zrangebyscore(
    key: string,
    min: number,
    max: number,
    limit: 'LIMIT',
    offset: number,
    count: number,
  ): Promise<string[]>;
  zrem(key: string, member: string): Promise<number>;
  multi(): RedisMulti;
}

/** Minutos desde medianoche en la zona del negocio. */
export function minutesOfDay(timeZone: string, now: Date): number {
  try {
    const [h = 0, m = 0] = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .format(now)
      .split(':')
      .map(Number);
    return h * 60 + m;
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

/**
 * Horas de silencio y agrupado de los avisos de cada usuario. Lo que no puede
 * salir ahora espera en Redis y lo recoge `NoticeDigestService`. Quien no ha
 * elegido nada no pasa por Redis: todo sale al momento, como siempre.
 */
@Injectable()
export class NoticeHoldService {
  private readonly logger = new Logger(NoticeHoldService.name);

  constructor(@InjectQueue(QUEUE_TELEGRAM) private readonly queue: Queue) {}

  private async redis(): Promise<RedisLike> {
    return (await this.queue.client) as unknown as RedisLike;
  }

  /** `true` = se ha guardado para más tarde; `false` = hay que enviarlo ya. */
  async holdIfNeeded(args: {
    channel: NoticeChannel;
    tenantId: string;
    userId: string;
    timezone: string;
    prefs: unknown;
    notice: HeldNotice;
    now?: Date;
  }): Promise<boolean> {
    const delivery = resolveNoticeDelivery(args.prefs);
    if (!delivery.grouping && !delivery.quiet.enabled) return false;
    if (IMMEDIATE_NOTICE_TYPES.includes(args.notice.type)) return false;
    const now = args.now ?? new Date();
    const member = memberOf(args.channel, args.tenantId, args.userId);
    try {
      const quiet = quietMinutesLeft(delivery.quiet, minutesOfDay(args.timezone, now));
      if (quiet > 0) {
        await this.add(member, args.notice, now.getTime() + quiet * 60_000);
        return true;
      }
      if (!delivery.grouping) return false;
      // El primero de una tanda sale ya; lo que llegue detrás, junto.
      if (await this.openBurst(member)) return false;
      const left = await (await this.redis()).pttl(burstKey(member));
      await this.add(member, args.notice, now.getTime() + Math.max(left, 1000));
      return true;
    } catch (err) {
      // Sin Redis, mejor que llegue suelto a que no llegue.
      this.logger.warn(`[avisos] no se pudo retener: ${(err as Error).message}`);
      return false;
    }
  }

  /** Abre el rato de agrupado; `false` si ya había uno abierto. */
  private async openBurst(member: string): Promise<boolean> {
    const set = await (
      await this.redis()
    ).set(burstKey(member), '1', 'PX', NOTICE_GROUPING_MINUTES * 60_000, 'NX');
    return set !== null;
  }

  private async add(member: string, notice: HeldNotice, releaseAt: number): Promise<void> {
    const redis = await this.redis();
    const { type, title, body, link, facilityId, userId, attempts } = notice;
    await redis.rpush(
      listKey(member),
      JSON.stringify({
        type,
        title,
        body,
        link,
        facilityId,
        userId,
        attempts,
      } satisfies HeldNotice),
    );
    await redis.ltrim(listKey(member), -MAX_HELD, -1);
    await redis.pexpire(listKey(member), HELD_TTL_MS);
    await redis.zadd(DUE_KEY, 'NX', releaseAt, member);
  }

  /** Recoge (una sola vez) lo que ya puede salir. */
  async takeDue(now = new Date()): Promise<HeldBatch[]> {
    const redis = await this.redis();
    const due = await redis.zrangebyscore(DUE_KEY, 0, now.getTime(), 'LIMIT', 0, 500);
    const batches: HeldBatch[] = [];
    for (const member of due) {
      // Con varias réplicas, solo quien lo quita de la cola lo envía.
      if ((await redis.zrem(DUE_KEY, member)) !== 1) continue;
      const result = await redis.multi().lrange(listKey(member), 0, -1).del(listKey(member)).exec();
      const raw = (result?.[0]?.[1] ?? []) as string[];
      if (raw.length === 0) continue;
      const [channel, tenantId, userId] = member.split('|') as [NoticeChannel, string, string];
      batches.push({
        channel,
        tenantId,
        userId,
        notices: raw.map((r) => JSON.parse(r) as HeldNotice),
      });
    }
    return batches;
  }

  /**
   * El resumen no ha salido: sus avisos esperan otra vez (cada vez más), hasta
   * `MAX_ATTEMPTS`; la campana los sigue teniendo.
   */
  async giveBack(batch: HeldBatch, now = new Date()): Promise<void> {
    const member = memberOf(batch.channel, batch.tenantId, batch.userId);
    for (const notice of batch.notices) {
      const attempts = (notice.attempts ?? 0) + 1;
      if (attempts >= MAX_ATTEMPTS) continue;
      await this.add(member, { ...notice, attempts }, now.getTime() + attempts * 5 * 60_000);
    }
  }

  /**
   * Tras enviar un resumen: si la persona agrupa, lo que llegue justo después
   * vuelve a esperar.
   */
  async afterDigest(batch: HeldBatch, prefs: unknown): Promise<void> {
    if (!resolveNoticeDelivery(prefs).grouping) return;
    await this.openBurst(memberOf(batch.channel, batch.tenantId, batch.userId));
  }
}

/**
 * Varios avisos retenidos en uno. Con uno solo, sale tal cual. `line` dice cómo
 * se enumera cada uno (Telegram sin detalles solo pone el tipo).
 */
export function digestNotice(
  notices: HeldNotice[],
  line: (n: HeldNotice) => string = (n) => n.title,
): HeldNotice {
  if (notices.length === 1) return notices[0]!;
  const shown = notices.slice(-5).map((n) => `• ${line(n)}`);
  const more = notices.length - shown.length;
  return {
    type: notices[notices.length - 1]!.type,
    title: `${notices.length} avisos nuevos`,
    body: [...shown, ...(more > 0 ? [`y ${more} más`] : [])].join('\n'),
    link: '/notifications',
  };
}
