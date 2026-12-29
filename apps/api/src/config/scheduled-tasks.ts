/**
 * Modo recuperación: `DISABLE_SCHEDULED_TASKS=true` impide que el proceso
 * registre tareas programadas de negocio (`@Cron`, `@Interval`, `@Timeout`)
 * y que arranquen las reanudaciones de `onApplicationBootstrap` que encolan
 * trabajo externo.
 *
 * Es una variable INDEPENDIENTE de `ENABLE_WORKERS_IN_API` (que decide si el
 * API ejecuta procesadores BullMQ y crons de los módulos gateados). No la
 * sustituye ni la reutiliza.
 *
 * Se lee de `process.env` directamente (como `workers-enabled.ts`) porque
 * `ScheduleModule.forRoot(...)` se evalúa en el decorador `@Module`, antes de
 * que exista `ConfigService`.
 *
 * Semántica (fail-closed): ausente o vacía = false (comportamiento normal).
 * Cualquier valor distinto de `false` cuenta como desactivado; así un valor
 * mal escrito nunca deja las tareas activas por error.
 */
export function scheduledTasksDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DISABLE_SCHEDULED_TASKS;
  if (raw === undefined || raw === '') return false;
  return raw !== 'false';
}

/**
 * Opciones de `ScheduleModule.forRoot()` (@nestjs/schedule 6.1.3). Con los tres
 * a `false`, `ScheduleExplorer` ignora los métodos decorados en su
 * `onModuleInit`: no se llama a `SchedulerOrchestrator.add*`, así que ninguna
 * tarea llega a crear su temporizador.
 */
export function scheduleModuleOptions(env: NodeJS.ProcessEnv = process.env): {
  cronJobs: boolean;
  intervals: boolean;
  timeouts: boolean;
} {
  const off = scheduledTasksDisabled(env);
  return { cronJobs: !off, intervals: !off, timeouts: !off };
}

/** Constante para los guards de arranque (`onApplicationBootstrap`). */
export const SCHEDULED_TASKS_DISABLED: boolean = scheduledTasksDisabled();
