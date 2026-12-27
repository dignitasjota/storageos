import { createHash } from 'node:crypto';

import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

import { normalizeIp } from '../../common/security/normalize-ip';

import { RateLimitRedis } from './rate-limit-redis';
import { SecurityEventsService } from './security-events.service';

/** Contraseñas malas seguidas que admite una cuenta antes del freno. */
export const ACCOUNT_MAX_ATTEMPTS = 10;
export const ACCOUNT_LOCK_MINUTES = 15;

const WINDOW_SECONDS = ACCOUNT_LOCK_MINUTES * 60;
const LOCK_SECONDS = ACCOUNT_LOCK_MINUTES * 60;
/** Cuánto se recuerda desde qué IP se ha entrado bien. */
const KNOWN_IP_SECONDS = 30 * 24 * 60 * 60;
/** Como mucho un correo al titular en este plazo. */
const NOTICE_SECONDS = 24 * 60 * 60;

/**
 * Apunta el intento antes de comprobar la contraseña (así una ráfaga no se
 * cuela). Devuelve -1 si la cuenta está frenada: esos intentos no alargan nada.
 */
const RESERVE = `
local n = tonumber(redis.call('get', KEYS[1]) or '0')
if n >= tonumber(ARGV[1]) then return -1 end
n = redis.call('incr', KEYS[1])
if n == 1 then redis.call('expire', KEYS[1], ARGV[2]) end
if n == tonumber(ARGV[1]) then redis.call('expire', KEYS[1], ARGV[3]) end
return n
`;

export interface AccountRef {
  surface: 'team' | 'portal' | 'admin';
  tenantSlug?: string | null | undefined;
  email: string;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

/**
 * Freno por cuenta ante fuerza bruta repartida entre muchas IP.
 *
 * Para que un tercero no pueda dejar fuera al titular: el freno es temporal,
 * recuperar la contraseña lo quita, y desde una IP en la que esa cuenta ya entró
 * bien se cuenta aparte. Se cuenta por email aunque la cuenta no exista, para
 * que no se note cuáles existen. Si Redis falla, no frena a nadie.
 */
@Injectable()
export class AccountThrottleService {
  constructor(
    private readonly redis: RateLimitRedis,
    private readonly events: SecurityEventsService,
  ) {}

  /**
   * Corta con 429 si la cuenta está frenada. `locking`: este intento es el
   * último admitido; si falla, hay que avisar al titular.
   */
  async attempt(account: AccountRef): Promise<{ locking: boolean }> {
    const id = accountId(account);
    const count = await this.redis.run(async (client) => {
      const ip = ipOf(account);
      const known = ip ? (await client.exists(`auth:known:${id}:${ip}`)) === 1 : false;
      const key = known ? `auth:fail:${id}:${ip}` : `auth:fail:${id}`;
      return Number(
        await client.eval(RESERVE, 1, key, ACCOUNT_MAX_ATTEMPTS, WINDOW_SECONDS, LOCK_SECONDS),
      );
    });
    if (count === -1) {
      await this.events.recordOnce(`${id}|${ipOf(account) ?? ''}`, {
        eventType: 'login_failed_throttled',
        emailAttempted: account.email,
        tenantSlugAttempted: account.tenantSlug,
        ipAddress: account.ipAddress,
        userAgent: account.userAgent,
        reason: 'account_rate_limited',
      });
      throw new HttpException(
        {
          code: 'account_temporarily_locked',
          message: `Demasiados intentos con esta cuenta. Espera ${ACCOUNT_LOCK_MINUTES} minutos o restablece la contraseña.`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { locking: count === ACCOUNT_MAX_ATTEMPTS };
  }

  /** Contraseña buena o recuperada: cuenta a cero y esa IP queda como conocida. */
  async clear(account: AccountRef): Promise<void> {
    const id = accountId(account);
    const ip = ipOf(account);
    await this.redis.run(async (client) => {
      await client.del(`auth:fail:${id}`, ...(ip ? [`auth:fail:${id}:${ip}`] : []));
      if (ip) await client.set(`auth:known:${id}:${ip}`, '1', 'EX', KNOWN_IP_SECONDS);
    });
  }

  /** `true` si toca avisar al titular (no se le ha avisado hace poco). */
  async claimNotice(account: AccountRef): Promise<boolean> {
    const reply = await this.redis.run((client) =>
      client.set(`auth:notice:${accountId(account)}`, '1', 'EX', NOTICE_SECONDS, 'NX'),
    );
    return reply === 'OK';
  }
}

/** Sin el email en claro en las claves de Redis. */
function accountId(account: AccountRef): string {
  return createHash('sha256')
    .update(
      [
        account.surface,
        account.tenantSlug?.trim().toLowerCase() ?? '',
        account.email.trim().toLowerCase(),
      ].join('|'),
    )
    .digest('hex');
}

function ipOf(account: AccountRef): string | null {
  return account.ipAddress ? normalizeIp(account.ipAddress) : null;
}
