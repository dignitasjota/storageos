import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { stagingProblems } from '../../common/staging/staging';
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
  // Solo en staging (`docker-compose.staging.yml`): en producción no se definen.
  'APP_ENV',
  'STAGING_ALLOWED_HOSTS',
]);

const root = join(__dirname, '../../../../..');

function appEnv(file: string): Map<string, string> {
  const compose = readFileSync(join(root, file), 'utf8');
  const block = compose.slice(compose.indexOf('x-app-env:'), compose.indexOf('\nx-logging:'));
  return new Map([...block.matchAll(/^ {2}([A-Z][A-Z0-9_]+): (.*)$/gm)].map((m) => [m[1]!, m[2]!]));
}
const passed = appEnv('docker-compose.portainer.yml');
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

describe('compose de staging', () => {
  const staging = appEnv('docker-compose.staging.yml');

  it('arranca con las obligatorias y pasa el control de staging', () => {
    const env: Record<string, string> = {};
    // `${X:?mensaje}` = obligatoria, sin valor por defecto.
    for (const [key, value] of staging) {
      const required = /^\$\{[A-Z0-9_]+:\?[^}]*\}$/.test(value);
      env[key] = required
        ? 'x'.repeat(40)
        : withoutVariables(value.replace(/\$\{[A-Z0-9_]+:\?[^}]*\}/g, 'x'));
    }
    env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
    expect(stagingProblems(env as NodeJS.ProcessEnv)).toEqual([]);
    expect(envSchema.safeParse(env).error?.issues ?? []).toEqual([]);
  });

  it('usa las mismas direcciones que la web que compila la CI', () => {
    const workflow = readFileSync(join(root, '.github/workflows/images-build.yml'), 'utf8');
    for (const key of ['API_BASE_URL', 'WEB_BASE_URL', 'MINIO_PUBLIC_URL']) {
      expect(workflow).toContain(`'${staging.get(key)}'`);
    }
  });

  it('no comparte volúmenes, redes ni nombres de servicio con producción', () => {
    const names = (file: string) => {
      const text = readFileSync(join(root, file), 'utf8');
      const services = text.slice(text.indexOf('\nservices:'), text.indexOf('\nnetworks:'));
      return new Set(
        [
          ...text.matchAll(/^ {4}name: (\S+)$/gm),
          ...services.matchAll(/^ {2}([a-z][a-z-]+):$/gm),
        ].map((m) => m[1]!),
      );
    };
    const production = names('docker-compose.portainer.yml');
    expect([...names('docker-compose.staging.yml')].filter((n) => production.has(n))).toEqual([]);
  });
});
