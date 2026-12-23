import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { envSchema } from '../env.schema';

const compose = readFileSync(
  resolve(__dirname, '../../../../../docker-compose.portainer.yml'),
  'utf8',
);
const appEnv = compose.slice(compose.indexOf('x-app-env'), compose.indexOf('\nservices:'));

describe('variables opcionales del stack', () => {
  it.each(['PORTAL_JWT_SECRET', 'SENTRY_DSN'])('%s llega a los contenedores', (name) => {
    expect(appEnv).toMatch(new RegExp(`^  ${name}: \\$\\{${name}:-\\}$`, 'm'));
  });

  it.each(['PORTAL_JWT_SECRET', 'SENTRY_DSN'] as const)('%s vacía no impide arrancar', (name) => {
    const result = envSchema.safeParse({ [name]: '' });
    const paths = result.success ? [] : result.error.issues.map((issue) => issue.path[0]);
    expect(paths).not.toContain(name);
  });
});
