import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

import { normalizeIp } from '../../common/security/normalize-ip';
import { RedisThrottlerStorage } from '../security-events/redis-throttler-storage';

/** Eventos que admite cada equipo por minuto (una ráfaga de alarmas). */
export const CAMERA_DEVICE_EVENTS_PER_MINUTE = 120;
/** Tokens que no son de ningún equipo, por IP y minuto. */
export const CAMERA_BAD_TOKENS_PER_MINUTE = 10;

const MINUTE = 60_000;

@Injectable()
export class CameraIngestLimits {
  constructor(private readonly storage: RedisThrottlerStorage) {}

  /** Corta con 429 a quien insiste con tokens malos. */
  async invalidToken(ip: string): Promise<void> {
    await this.hit(`camera-bad:${normalizeIp(ip)}`, CAMERA_BAD_TOKENS_PER_MINUTE);
  }

  /** Un equipo averiado o un token filtrado no puede llenar el almacén. */
  async device(deviceId: string): Promise<void> {
    await this.hit(`camera-device:${deviceId}`, CAMERA_DEVICE_EVENTS_PER_MINUTE);
  }

  private async hit(key: string, limit: number): Promise<void> {
    const record = await this.storage.increment(key, MINUTE, limit, MINUTE, 'default');
    if (record.isBlocked) {
      throw new HttpException(
        { code: 'too_many_events', message: 'Demasiadas peticiones, prueba más tarde' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
