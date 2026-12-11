import { AsyncLocalStorage } from 'node:async_hooks';

import { Logger } from '@nestjs/common';

/** Lo que pasa durante una ejecución de una tarea programada. */
export interface CronRunStore {
  /** Errores lanzados o escritos en el log mientras corría. */
  errors: string[];
  /** Otra réplica ya la había hecho: esta no ha ejecutado nada. */
  skipped: boolean;
  done: boolean;
}

export const cronRunContext = new AsyncLocalStorage<CronRunStore>();

/** La ejecución no ha hecho nada porque otra réplica ya la reservó. */
export function markCronRunSkipped(): void {
  const store = cronRunContext.getStore();
  if (store) store.skipped = true;
}

let patched = false;

/**
 * Casi todas las tareas atrapan sus errores y solo los escriben en el log (y
 * @nestjs/schedule hace lo mismo con los que se escapan). Para saber si una
 * ejecución ha ido bien se apuntan los `logger.error` que ocurren dentro.
 */
export function captureCronErrors(): void {
  if (patched) return;
  patched = true;
  const original = Logger.prototype.error;
  Logger.prototype.error = function error(this: Logger, message: unknown, ...rest: unknown[]) {
    const store = cronRunContext.getStore();
    if (store && !store.done && store.errors.length < 20) {
      store.errors.push(message instanceof Error ? message.message : String(message));
    }
    return (original as (...args: unknown[]) => void).call(this, message, ...rest);
  } as typeof Logger.prototype.error;
}
