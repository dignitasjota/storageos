import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * El API y el worker esperan a que el servicio `migrate` termine con éxito: si
 * su guion saliera con 0 tras un fallo, arrancarían sobre la base sin migrar.
 */
const compose = readFileSync(
  resolve(__dirname, '../../../../../docker-compose.portainer.yml'),
  'utf8',
);

function migrateScript(): string {
  const service = compose.slice(compose.indexOf('\n  migrate:'));
  const block = /command:\n {6}- \|\n((?: {8}.*\n)+)/.exec(service);
  if (!block?.[1]) throw new Error('No se encuentra el guion del servicio migrate');
  return block[1].replace(/^ {8}/gm, '');
}

function run(prismaExit: number): number | null {
  const script = `node() { return ${prismaExit}; }\n${migrateScript()}`;
  return spawnSync('/bin/sh', ['-c', script]).status;
}

describe('servicio migrate del stack', () => {
  it('sale con error si la migración falla', () => {
    expect(run(1)).not.toBe(0);
  });

  it('sale bien si la migración se aplica', () => {
    expect(run(0)).toBe(0);
  });
});
