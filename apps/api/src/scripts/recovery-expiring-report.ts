/**
 * Informe de SOLO LECTURA: lista los trabajos de todas las colas que caducarían
 * si se reanudaran ahora (más de 48 h desde timestamp + delay). No modifica nada.
 *
 * Uso (en el contenedor del worker, con las mismas variables REDIS_*):
 *   node dist/scripts/recovery-expiring-report.js
 *
 * Se ejecuta ANTES de quitar una pausa de cola y se revisa cada trabajo listado:
 * los que caducan se descartan al reanudarse (con motivo anotado), así que hay
 * que reconciliarlos a mano si la acción sigue haciendo falta.
 */
import { WORKER_QUEUES } from '../config/recovery-worker';
import {
  listJobsThatWouldExpire,
  redisConnectionFromEnv,
  type ExpiringJobReport,
} from '../modules/queues/recovery-queue-control';

async function main(): Promise<void> {
  const connection = redisConnectionFromEnv(process.env);
  const byQueue: Record<string, ExpiringJobReport[]> = {};
  for (const queue of WORKER_QUEUES) {
    byQueue[queue] = await listJobsThatWouldExpire(connection, queue);
  }
  const total = Object.values(byQueue).reduce((sum, list) => sum + list.length, 0);
  process.stdout.write(
    `${JSON.stringify({ checkedAt: new Date().toISOString(), total, byQueue }, null, 2)}\n`,
  );
  process.exit(0);
}

main().catch((err: unknown) => {
  process.stderr.write(`recovery-expiring-report: ${(err as Error).message}\n`);
  process.exit(1);
});
