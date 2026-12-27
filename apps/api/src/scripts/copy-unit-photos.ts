/**
 * Copia las fotos de trastero subidas antes al almacén privado y apunta la ficha
 * a la copia. Sin argumentos solo lista; con `--apply` lo hace. No borra los
 * originales y se puede repetir. `--revert --apply` lo deshace (para volver a una
 * versión anterior).
 *
 *   node dist/scripts/copy-unit-photos.js [--apply] [--revert]
 */
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@storageos/database';

import { envSchema, type Env } from '../config/env.schema';
import { copyUnitPhotos } from '../modules/facilities/unit-photos';
import { FilesService } from '../modules/files/files.service';

async function main(): Promise<void> {
  // Mismas variables y valores por defecto que el API.
  const env = envSchema.parse(process.env);
  const files = new FilesService({
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>);
  // Recorre todos los negocios: necesita el usuario administrador de la base.
  const db = new PrismaClient({ datasources: { db: { url: env.DATABASE_ADMIN_URL } } });
  const apply = process.argv.includes('--apply');
  const revert = process.argv.includes('--revert');
  try {
    const report = await copyUnitPhotos(db, files, { apply, revert });
    for (const key of report.done) console.info(`${apply ? 'hecha' : 'pendiente'}: ${key}`);
    for (const key of report.missing) console.warn(`no está en el almacén: ${key}`);
    for (const f of report.failed) console.error(`fallo: ${f.key}: ${f.error}`);
    console.info(
      `${report.done.length} foto(s) ${apply ? 'hechas' : 'por hacer'}, ${report.missing.length} sin fichero, ${report.failed.length} con fallo`,
    );
    if (report.failed.length > 0) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
