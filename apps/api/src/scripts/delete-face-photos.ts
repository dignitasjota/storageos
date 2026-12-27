/**
 * Borra las fotos faciales guardadas y revoca sus credenciales. Sin argumentos
 * solo lista; con `--apply` lo hace (no se puede deshacer). Se puede repetir.
 *
 *   node dist/scripts/delete-face-photos.js [--apply]
 */
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@storageos/database';

import { envSchema, type Env } from '../config/env.schema';
import { deleteFacePhotos } from '../modules/access/face-photos';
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
  try {
    const report = await deleteFacePhotos(db, files, { apply });
    for (const key of report.photos) console.info(`${apply ? 'borrada' : 'por borrar'}: ${key}`);
    for (const c of report.credentials) {
      console.info(`credencial ${c.id} (negocio ${c.tenantId}, estaba ${c.status})`);
    }
    for (const f of report.failed) console.error(`fallo: ${f.key}: ${f.error}`);
    console.info(
      `${report.photos.length} foto(s) ${apply ? 'borradas' : 'por borrar'}, ${report.credentials.length} credencial(es) ${apply ? 'cerradas' : 'por cerrar'}, ${report.failed.length} con fallo`,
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
