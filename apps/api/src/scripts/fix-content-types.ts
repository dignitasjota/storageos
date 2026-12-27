/**
 * Revisa el tipo de contenido de los ficheros ya guardados. Sin argumentos solo
 * lista; con `--apply` los corrige. Se puede repetir.
 *
 *   node dist/scripts/fix-content-types.js [--apply]
 */
import { ConfigService } from '@nestjs/config';

import { envSchema, type Env } from '../config/env.schema';
import { FilesService } from '../modules/files/files.service';

async function main(): Promise<void> {
  // Mismas variables y valores por defecto que el API.
  const env = envSchema.parse(process.env);
  const files = new FilesService({
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>);
  const apply = process.argv.includes('--apply');
  const changes = await files.repairContentTypes({ apply });
  for (const c of changes) console.info(`${c.bucket}/${c.key}: ${c.from} -> ${c.to}`);
  console.info(`${changes.length} objeto(s) ${apply ? 'corregidos' : 'por corregir'}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
