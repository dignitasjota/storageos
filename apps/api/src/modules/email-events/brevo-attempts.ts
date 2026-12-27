import { normalizeIp } from '../../common/security/normalize-ip';

import type { RateLimitRedis } from '../security-events/rate-limit-redis';

/** Tokens malos que se admiten desde una misma IP antes de frenarla. */
export const BREVO_MAX_FAILURES = 10;
export const BREVO_LOCK_MINUTES = 15;
/** Por debajo de esto el token se puede llegar a adivinar: se avisa al arrancar. */
export const BREVO_TOKEN_MIN_LENGTH = 32;

/**
 * Comprueba el freno y apunta el fallo en un solo paso: así una ráfaga no se
 * cuela entre medias. Devuelve 1 si la IP ya está frenada.
 */
const ATTEMPT = `
if tonumber(redis.call('get', KEYS[1]) or '0') >= tonumber(ARGV[1]) then return 1 end
if ARGV[2] == '1' then
  if redis.call('incr', KEYS[1]) == 1 then redis.call('expire', KEYS[1], ARGV[3]) end
end
return 0
`;

/**
 * El token de Brevo va en la URL, así que lo que impide adivinarlo es no dejar
 * probar muchos. Una IP frenada no entra ni con el token bueno (si no, el freno
 * no serviría). Si Redis falla, no frena a nadie.
 */
export async function isBrevoIpLocked(
  redis: RateLimitRedis,
  ip: string | undefined,
  failed: boolean,
): Promise<boolean> {
  const key = `webhook:brevo:fail:${normalizeIp(ip ?? '')}`;
  const reply = await redis.run((client) =>
    client.eval(ATTEMPT, 1, key, BREVO_MAX_FAILURES, failed ? '1' : '0', BREVO_LOCK_MINUTES * 60),
  );
  return reply === 1;
}
