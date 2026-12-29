import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { envSchema } from '../env.schema';

/**
 * Una variable del esquema que el compose no pasa se ignora en producción sin que
 * nadie se entere (los plazos de conservación, por ejemplo). Cada una está en el
 * compose o aquí, con su motivo.
 */
const NOT_CONFIGURABLE = new Set([
  // Fijadas por la imagen.
  'PORT',
  // Direcciones oficiales de la AEAT, con su valor en el código.
  'AEAT_SANDBOX_ENDPOINT',
  'AEAT_PRODUCTION_ENDPOINT',
  // Nombres antiguos de EMAIL_FROM_*.
  'SMTP_FROM',
  'SMTP_FROM_NAME',
  // Activarlo cobraría a los inquilinos en la cuenta de la plataforma.
  'TENANT_CARD_PAYMENTS_ENABLED',
  // Simuladores para desarrollo: en producción no se usan.
  'GSC_MODE',
  'SISTRIX_MODE',
  'PAGESPEED_MODE',
  'SOCIAL_MODE',
  'AD_CONVERSIONS_MODE',
  'GA4_MP_MODE',
]);

const compose = readFileSync(
  join(__dirname, '../../../../../docker-compose.portainer.yml'),
  'utf8',
);
const block = compose.slice(compose.indexOf('x-app-env:'), compose.indexOf('\nservices:'));
const passed = new Map(
  [...block.matchAll(/^ {2}([A-Z][A-Z0-9_]+): (.*)$/gm)].map((m) => [m[1]!, m[2]!]),
);
const schema = (envSchema as unknown as { _def: { schema: { shape: Record<string, unknown> } } })
  ._def.schema.shape;

/** Lo que recibe el contenedor sin ninguna variable puesta en Portainer. */
function withoutVariables(value: string): string {
  return value
    .replace(/^'(.*)'$/, '$1')
    .replace(/\$\{[A-Z0-9_]+(?::-((?:[^{}]|\$\{[^}]*\})*))?\}/g, (_, fallback) => fallback ?? '')
    .replace(/\$\{[A-Z0-9_]+\}/g, '');
}

describe('variables del API en el compose de producción', () => {
  it('cada variable del esquema llega al contenedor o tiene su motivo para no llegar', () => {
    const missing = Object.keys(schema).filter(
      (key) => !passed.has(key) && !NOT_CONFIGURABLE.has(key) && key !== 'ENABLE_WORKERS_IN_API',
    );
    expect(missing).toEqual([]);
  });

  it('el API arranca solo con las obligatorias', () => {
    const env: Record<string, string> = {};
    for (const [key, value] of passed) env[key] = withoutVariables(value);
    const secret = 'x'.repeat(40);
    Object.assign(env, {
      DATABASE_URL: 'postgresql://app:app@postgres:5432/db',
      DATABASE_ADMIN_URL: 'postgresql://admin:admin@postgres:5432/db',
      REDIS_PASSWORD: secret,
      MINIO_ACCESS_KEY: 'minio',
      MINIO_SECRET_KEY: secret,
      JWT_ACCESS_SECRET: secret,
      JWT_2FA_PENDING_SECRET: secret,
      SUPER_ADMIN_JWT_SECRET: secret,
      MASTER_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    });
    const parsed = envSchema.safeParse(env);
    expect(parsed.error?.issues ?? []).toEqual([]);
  });
});
