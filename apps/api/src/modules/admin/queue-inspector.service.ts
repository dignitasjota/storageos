import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Queue } from 'bullmq';

import {
  QUEUE_AUTOMATIONS,
  QUEUE_BILLING,
  QUEUE_COMMUNICATIONS,
  QUEUE_DUNNING,
  QUEUE_EMAIL,
  QUEUE_PAYMENTS,
  QUEUE_REPORTS,
  QUEUE_SEO,
  QUEUE_SEO_CRAWL,
  QUEUE_SEO_PAGESPEED,
  QUEUE_SEO_SISTRIX,
  QUEUE_TELEGRAM,
  QUEUE_VERIFACTU,
  QUEUE_WEBHOOKS,
} from '../queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../queues/workers-heartbeat.cron';

const PAUSE_KEY = 'admin:queue-paused:';
const SAMPLES_KEY = 'admin:queue-waiting:';
/** Entre dos muestras de lo que espera en una cola pasa al menos esto. */
const SAMPLE_SPACING_MS = 5 * 60_000;
const SAMPLES_KEPT = 6;
/** A partir de aquí Redis se enseña como aviso. */
export const REDIS_WARN_PCT = 80;

export interface QueuePauseInfo {
  at: string;
  /** Null si se pausó sin pasar por el panel. */
  by: string | null;
}

/** Cuánto esperaba en una cola en un momento dado. */
export interface WaitingSample {
  at: number;
  waiting: number;
}

export interface RedisMemory {
  usedBytes: number;
  maxBytes: number;
  pct: number;
}

/** Todas las colas y lo que hay que saber de Redis para el panel y la vigilancia. */
@Injectable()
export class QueueInspectorService {
  readonly queues: Queue[];

  constructor(
    @InjectQueue(QUEUE_BILLING) private readonly billing: Queue,
    @InjectQueue(QUEUE_DUNNING) dunning: Queue,
    @InjectQueue(QUEUE_PAYMENTS) payments: Queue,
    @InjectQueue(QUEUE_VERIFACTU) verifactu: Queue,
    @InjectQueue(QUEUE_EMAIL) email: Queue,
    @InjectQueue(QUEUE_COMMUNICATIONS) communications: Queue,
    @InjectQueue(QUEUE_AUTOMATIONS) automations: Queue,
    @InjectQueue(QUEUE_REPORTS) reports: Queue,
    @InjectQueue(QUEUE_WEBHOOKS) webhooks: Queue,
    @InjectQueue(QUEUE_SEO) seo: Queue,
    @InjectQueue(QUEUE_SEO_SISTRIX) seoSistrix: Queue,
    @InjectQueue(QUEUE_SEO_CRAWL) seoCrawl: Queue,
    @InjectQueue(QUEUE_SEO_PAGESPEED) seoPagespeed: Queue,
    @InjectQueue(QUEUE_TELEGRAM) telegram: Queue,
  ) {
    this.queues = [
      billing,
      dunning,
      payments,
      verifactu,
      email,
      communications,
      automations,
      reports,
      webhooks,
      seo,
      seoSistrix,
      seoCrawl,
      seoPagespeed,
      telegram,
    ];
  }

  byName(name: string): Queue {
    const queue = this.queues.find((q) => q.name === name);
    if (!queue) {
      throw new NotFoundException({ code: 'queue_not_found', message: 'Cola no encontrada' });
    }
    return queue;
  }

  async workerDown(): Promise<boolean> {
    return !(await (await this.billing.client).get(WORKERS_HEARTBEAT_KEY));
  }

  async pauseInfo(name: string): Promise<QueuePauseInfo | null> {
    const raw = await (await this.billing.client).get(PAUSE_KEY + name);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as QueuePauseInfo;
    } catch {
      return null;
    }
  }

  async setPauseInfo(name: string, info: QueuePauseInfo): Promise<void> {
    await (await this.billing.client).set(PAUSE_KEY + name, JSON.stringify(info));
  }

  async clearPauseInfo(name: string): Promise<void> {
    await (await this.billing.client).del(PAUSE_KEY + name);
  }

  /** Las últimas muestras, la más nueva primero. */
  async waitingSamples(name: string): Promise<WaitingSample[]> {
    const raw = await (await this.billing.client).lrange(SAMPLES_KEY + name, 0, SAMPLES_KEPT - 1);
    return raw.map((r) => JSON.parse(r) as WaitingSample);
  }

  async addWaitingSample(name: string, sample: WaitingSample): Promise<void> {
    const client = await this.billing.client;
    const [last] = await this.waitingSamples(name);
    if (last && sample.at - last.at < SAMPLE_SPACING_MS) return;
    await client.lpush(SAMPLES_KEY + name, JSON.stringify(sample));
    await client.ltrim(SAMPLES_KEY + name, 0, SAMPLES_KEPT - 1);
    await client.expire(SAMPLES_KEY + name, 3600);
  }

  /** Memoria usada frente al máximo; null si Redis no tiene tope (desarrollo). */
  async memory(): Promise<RedisMemory | null> {
    const info = await (await this.billing.client).info('memory');
    const field = (name: string) => Number(info.match(new RegExp(`^${name}:(\\d+)`, 'm'))?.[1]);
    const usedBytes = field('used_memory');
    const maxBytes = field('maxmemory');
    if (!usedBytes || !maxBytes) return null;
    return { usedBytes, maxBytes, pct: Math.round((usedBytes / maxBytes) * 100) };
  }
}
