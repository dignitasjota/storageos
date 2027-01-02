/**
 * Trabajos a la vez en las colas que mueven dinero. Se lee al declarar el
 * procesador (antes de `ConfigService`). Subirlo pide más conexiones de base de
 * datos (`DATABASE_POOL_SIZE`).
 */
export function queueConcurrency(variable: string, fallback: number): number {
  const n = Number.parseInt(process.env[variable] ?? '', 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 20) : fallback;
}
