import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Cada compose que arranca en producción tiene que poner la variable al API. */
describe('ENABLE_WORKERS_IN_API en los compose', () => {
  it.each([
    'docker-compose.portainer.yml',
    'docker-compose.staging.yml',
    'docker-compose.prod.yml',
  ])('%s la define', (file) => {
    const compose = readFileSync(join(__dirname, '../../../../..', file), 'utf8');
    expect(compose).toMatch(/ENABLE_WORKERS_IN_API: 'false'/);
  });
});
