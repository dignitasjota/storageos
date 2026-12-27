import { Global, Module } from '@nestjs/common';

import { RateLimitRedis } from './rate-limit-redis';
import { RedisThrottlerStorage } from './redis-throttler-storage';

/** Redis de los límites de acceso: el global por IP y el freno por cuenta. */
@Global()
@Module({
  providers: [RateLimitRedis, RedisThrottlerStorage],
  exports: [RateLimitRedis, RedisThrottlerStorage],
})
export class RateLimitModule {}
