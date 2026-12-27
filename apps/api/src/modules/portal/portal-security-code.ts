import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';

import type { PortalSecurityCodePurpose } from '@storageos/shared';
import type { Queue } from 'bullmq';

/**
 * Código de un solo uso que se envía al email de la ficha para cambiar cómo se
 * entra en el área de clientes. Va ligado al inquilino, a lo que se quiere
 * hacer, a su versión de sesión y a la dirección a la que se mandó: si algo de
 * eso cambia, el código deja de valer.
 */
export const PORTAL_CODE_TTL_SECONDS = 15 * 60;
const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_HOUR = 5;

interface CodeScope {
  queue: Queue;
  secret: string;
  customerId: string;
  purpose: PortalSecurityCodePurpose;
  sessionVersion: number;
  email: string;
}

const codeKey = (s: CodeScope) => `portal:code:${s.purpose}:${s.customerId}`;

function digest(s: CodeScope, code: string): Buffer {
  return createHmac('sha256', s.secret)
    .update(
      [s.customerId, s.purpose, s.sessionVersion, s.email.trim().toLowerCase(), code].join('\n'),
    )
    .digest();
}

export async function issuePortalCode(scope: CodeScope): Promise<string> {
  const client = await scope.queue.client;
  const sentKey = `portal:code-sent:${scope.customerId}`;
  const sent = await client.incr(sentKey);
  if (sent === 1) await client.expire(sentKey, 3600);
  if (sent > MAX_CODES_PER_HOUR) {
    throw new HttpException(
      {
        code: 'identity_code_too_many',
        message: 'Has pedido demasiados códigos. Espera un rato y vuelve a intentarlo.',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  await client.set(
    codeKey(scope),
    digest(scope, code).toString('hex'),
    'EX',
    PORTAL_CODE_TTL_SECONDS,
  );
  await client.del(`${codeKey(scope)}:attempts`);
  return code;
}

/**
 * Comprueba el código sin gastarlo y devuelve la función que lo gasta, para no
 * perderlo si la operación falla por otro motivo (p. ej. email ya usado).
 */
export async function checkPortalCode(
  scope: CodeScope,
  code: string | undefined,
): Promise<() => Promise<void>> {
  if (!code) {
    throw new BadRequestException({
      code: 'identity_code_required',
      message: 'Pide un código: te lo enviamos a tu email para comprobar que eres tú.',
    });
  }
  const invalid = () =>
    new BadRequestException({
      code: 'identity_code_invalid',
      message: 'El código no es correcto o ha caducado',
    });
  const client = await scope.queue.client;
  const key = codeKey(scope);
  const stored = await client.get(key);
  if (!stored) throw invalid();
  const attempts = await client.incr(`${key}:attempts`);
  await client.expire(`${key}:attempts`, PORTAL_CODE_TTL_SECONDS);
  if (attempts > MAX_ATTEMPTS) {
    await client.del(key);
    throw invalid();
  }
  const expected = Buffer.from(stored, 'hex');
  const actual = digest(scope, code.trim());
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw invalid();
  return async () => {
    // Un solo uso: de dos peticiones a la vez solo pasa una.
    if ((await client.del(key)) !== 1) throw invalid();
  };
}
