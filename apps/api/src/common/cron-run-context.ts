import { AsyncLocalStorage } from 'node:async_hooks';

import { Logger } from '@nestjs/common';

/** Lo que pasa durante una ejecución de una tarea programada. */
export interface CronRunStore {
  /** Errores lanzados o escritos en el log mientras corría. */
  errors: string[];
  /** Otra réplica ya la había hecho: esta no ha ejecutado nada. */
  skipped: boolean;
  done: boolean;
  /** Tarea en curso y reservas diarias que ha hecho. */
  job?: string;
  claims?: { name: string; runOn: Date }[];
}

export const cronRunContext = new AsyncLocalStorage<CronRunStore>();

/** La ejecución no ha hecho nada porque otra réplica ya la reservó. */
export function markCronRunSkipped(): void {
  const store = cronRunContext.getStore();
  if (store) store.skipped = true;
}

const running = new Set<Promise<unknown>>();
let draining = false;

/** Apunta una ejecución en curso para que el cierre del proceso la espere. */
export function trackRunningCron<T>(run: Promise<T>): Promise<T> {
  running.add(run);
  const forget = () => void running.delete(run);
  void run.then(forget, forget);
  return run;
}

/** Mientras el proceso se cierra no empiezan ejecuciones nuevas. */
export const cronsDraining = (): boolean => draining;

/**
 * Espera a las tareas en curso antes de cortar la base de datos: un despliegue
 * las dejaba a medias. Con tope, para que Docker no tenga que matar el proceso
 * (`stop_grace_period` de los compose es mayor).
 */
export async function waitForRunningCrons(maxMs = CRON_DRAIN_MS): Promise<boolean> {
  if (running.size === 0) return true;
  draining = true;
  let timer: NodeJS.Timeout | undefined;
  const finished = await Promise.race([
    Promise.allSettled([...running]).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), maxMs);
    }),
  ]);
  clearTimeout(timer);
  draining = false;
  if (!finished) {
    new Logger('CronDrain').warn(`${running.size} tareas siguen en curso al cerrar el proceso`);
  }
  return finished;
}

// En las pruebas, menos que el tiempo máximo de un `afterAll`: una tarea que
// coincide con el cierre no debe hacer fallar la suite.
const CRON_DRAIN_MS = process.env.NODE_ENV === 'test' ? 5_000 : 60_000;

/**
 * Un fallo que la tarea atrapa y deja pasar (un elemento, un negocio): se escribe
 * como aviso y además cuenta en la ejecución, que si no salía en verde. Fuera de
 * una tarea programada es solo un aviso.
 */
export function cronProblem(logger: Logger, message: string): void {
  const store = cronRunContext.getStore();
  if (store && !store.done && store.errors.length < 20) store.errors.push(message);
  logger.warn(message);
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
