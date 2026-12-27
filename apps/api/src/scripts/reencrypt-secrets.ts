/**
 * Pasa lo cifrado en la base de datos a la clave activa
 * (`ENCRYPTION_ACTIVE_KEY`). Sin argumentos solo cuenta; con `--apply` lo hace.
 * Se puede repetir. Para deshacerlo, `ENCRYPTION_ACTIVE_KEY=master` y volver a
 * ejecutarlo; antes de volver a una versión anterior de la app, además con
 * `--for-previous-version`. No escribe ningún secreto en pantalla.
 *
 *   node dist/scripts/reencrypt-secrets.js [--apply] [--for-previous-version]
 */
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@storageos/database';

import { CryptoService } from '../common/crypto/crypto.service';
import { MASTER_KEY_ID } from '../common/crypto/keyring';
import { reencryptSecrets } from '../common/crypto/reencrypt-secrets';
import { envSchema, type Env } from '../config/env.schema';

async function main(): Promise<void> {
  // Mismas variables y valores por defecto que el API.
  const env = envSchema.parse(process.env);
  const crypto = new CryptoService({
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>);
  const apply = process.argv.includes('--apply');
  const forPreviousVersion = process.argv.includes('--for-previous-version');
  const active = env.ENCRYPTION_ACTIVE_KEY || MASTER_KEY_ID;
  if (forPreviousVersion && active !== MASTER_KEY_ID) {
    throw new Error(`--for-previous-version necesita ENCRYPTION_ACTIVE_KEY=${MASTER_KEY_ID}`);
  }
  // Recorre todos los negocios: necesita el usuario administrador de la base.
  const db = new PrismaClient({ datasources: { db: { url: env.DATABASE_ADMIN_URL } } });
  try {
    console.info(`Clave activa: ${active}${apply ? '' : ' (solo se cuenta, sin cambios)'}`);
    const report = await reencryptSecrets(db, crypto, { apply, forPreviousVersion });
    let pending = 0;
    let failed = 0;
    for (const c of report.columns) {
      pending += c.pending;
      failed += c.failed.length;
      if (c.pending === 0 && c.failed.length === 0) continue;
      console.info(`${c.column}: ${c.pending} ${apply ? 'cambiados' : 'por cambiar'}`);
      for (const id of c.failed) console.error(`${c.column}: no se puede descifrar la fila ${id}`);
    }
    for (const name of report.unknown) console.warn(`sin apuntar y parece cifrado: ${name}`);
    console.info(
      `${pending} valor(es) ${apply ? 'cambiados' : 'por cambiar'}, ${failed} sin descifrar`,
    );
    if (failed > 0 || report.unknown.length > 0) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
