import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';

import { RateLimitRedis } from './rate-limit-redis';

/** Devuelve [aciertos, ms que le quedan a la cuenta, ms que le quedan de corte]. */
const INCREMENT = `
local blocked = redis.call('pttl', KEYS[2])
if blocked > 0 then return { tonumber(ARGV[2]) + 1, blocked, blocked } end
local hits = redis.call('incr', KEYS[1])
local left = redis.call('pttl', KEYS[1])
if left < 0 then
  redis.call('pexpire', KEYS[1], ARGV[1])
  left = tonumber(ARGV[1])
end
if hits > tonumber(ARGV[2]) then
  redis.call('set', KEYS[2], '1', 'PX', ARGV[3])
  redis.call('del', KEYS[1])
  return { hits, left, tonumber(ARGV[3]) }
end
return { hits, left, 0 }
`;

type StorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/**
 * Contadores del límite de peticiones en Redis: sobreviven a un reinicio y se
 * comparten entre réplicas. Si Redis falla, cuenta en memoria como antes.
 */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly fallback = new ThrottlerStorageService();

  constructor(private readonly redis: RateLimitRedis) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<StorageRecord> {
    const reply = await this.redis.run(
      (client) =>
        client.eval(
          INCREMENT,
          2,
          `thr:${throttlerName}:${key}`,
          `thr:block:${throttlerName}:${key}`,
          ttl,
          limit,
          blockDuration,
        ) as Promise<[number, number, number]>,
    );
    if (!reply) {
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }
    const [totalHits, expiresMs, blockMs] = reply;
    return {
      totalHits,
      timeToExpire: Math.ceil(expiresMs / 1000),
      isBlocked: blockMs > 0,
      timeToBlockExpire: Math.ceil(blockMs / 1000),
    };
  }

  onApplicationShutdown(): void {
    this.fallback.onApplicationShutdown();
  }
}
