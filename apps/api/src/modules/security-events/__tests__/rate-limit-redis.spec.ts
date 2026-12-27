import { AccountThrottleService } from '../account-throttle.service';
import { RateLimitRedis } from '../rate-limit-redis';
import { RedisThrottlerStorage } from '../redis-throttler-storage';

import type { SecurityEventsService } from '../security-events.service';
import type { ConfigService } from '@nestjs/config';

/** Un puerto en el que no escucha nadie: Redis caído. */
function downRedis(): RateLimitRedis {
  const values: Record<string, unknown> = { REDIS_HOST: '127.0.0.1', REDIS_PORT: 1, REDIS_DB: 0 };
  return new RateLimitRedis({ get: (key: string) => values[key] } as unknown as ConfigService<
    never,
    true
  >);
}

describe('límites de acceso con Redis caído', () => {
  const redis = downRedis();

  beforeAll(() => redis.onModuleInit());
  afterAll(() => redis.onApplicationShutdown());

  it('el freno por cuenta no deja a nadie fuera', async () => {
    const service = new AccountThrottleService(redis, {} as SecurityEventsService);
    const account = { surface: 'team' as const, email: 'a@example.com', ipAddress: '203.0.113.1' };
    for (let i = 0; i < 25; i++) {
      await expect(service.attempt(account)).resolves.toEqual({ locking: false });
    }
    await expect(service.clear(account)).resolves.toBeUndefined();
    await expect(service.claimNotice(account)).resolves.toBe(false);
  });

  it('el límite por IP sigue contando en memoria', async () => {
    const storage = new RedisThrottlerStorage(redis);
    const hit = () => storage.increment('k', 60_000, 2, 60_000, 'default');
    await expect(hit()).resolves.toMatchObject({ totalHits: 1, isBlocked: false });
    await hit();
    await expect(hit()).resolves.toMatchObject({ isBlocked: true });
    storage.onApplicationShutdown();
  });
});
