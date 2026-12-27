import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

import type { Env } from '../../config/env.schema';

const COMMAND_TIMEOUT_MS = 1_000;
const CONNECT_WAIT_MS = 2_000;

/**
 * Conexión a Redis propia de los límites de acceso. No sirve la de BullMQ: esa
 * encola las órdenes mientras Redis no responde, y aquí una orden tiene que
 * fallar enseguida para que nadie se quede esperando (ni fuera).
 */
@Injectable()
export class RateLimitRedis implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RateLimitRedis.name);
  private readonly client: Redis;
  private lastWarnAt = 0;

  constructor(config: ConfigService<Env, true>) {
    const password = config.get('REDIS_PASSWORD', { infer: true });
    this.client = new Redis({
      host: config.get('REDIS_HOST', { infer: true }),
      port: config.get('REDIS_PORT', { infer: true }),
      db: config.get('REDIS_DB', { infer: true }),
      ...(password ? { password } : {}),
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: COMMAND_TIMEOUT_MS,
    });
    this.client.on('error', (err: Error) => this.warn(err));
  }

  /** Espera un momento a la conexión; si no llega, se arranca igual. */
  async onModuleInit(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.client.connect().catch((err: unknown) => this.warn(err)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CONNECT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  onApplicationShutdown(): void {
    this.client.disconnect();
  }

  /** Ejecuta `work`; si Redis falla devuelve `null` (quien llama decide). */
  async run<T>(work: (client: Redis) => Promise<T>): Promise<T | null> {
    try {
      return await work(this.client);
    } catch (err) {
      this.warn(err);
      return null;
    }
  }

  /** Como mucho un aviso por minuto: con Redis caído fallaría cada petición. */
  private warn(err: unknown): void {
    if (Date.now() - this.lastWarnAt < 60_000) return;
    this.lastWarnAt = Date.now();
    this.logger.warn(`Redis no responde para los límites de acceso: ${String(err)}`);
  }
}
