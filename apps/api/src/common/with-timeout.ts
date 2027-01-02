/** Lo que una petición espera para dejar un trabajo en la cola. */
export const ENQUEUE_TIMEOUT_MS = 5000;

/**
 * Deja de esperar pasado `ms`. Con Redis caído, un comando de ioredis se queda
 * en cola unos cuatro minutos antes de fallar: las pantallas y los `/health` no
 * pueden esperar tanto.
 */
export async function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  message = `Sin respuesta en ${Math.round(ms / 1000)} s`,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
