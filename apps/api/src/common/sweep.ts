import type { Logger } from '@nestjs/common';

const MINUTE_MS = 60_000;
const DEFAULT_BATCH = 200;
/** Lo que puede durar un repaso diario; los frecuentes pasan su propio tope. */
const DEFAULT_MAX_MS = 60 * MINUTE_MS;

export interface SweepOptions<T> {
  logger: Logger;
  /** Qué se repasa, para el registro y el aviso («planes de pago»). */
  task: string;
  /**
   * Una página, en un orden estable y total (por `id`, o con el `id` como
   * desempate), a partir de la clave (`key`) del último elemento de la anterior. Por valores y no
   * con el `cursor` de Prisma: los elementos ya tratados salen del filtro, y con
   * `skip: 1` se perdería uno sin tratar.
   */
  page: (after: string | undefined, take: number) => Promise<T[]>;
  /** La clave del orden: identifica a un solo elemento (por defecto, su `id`). */
  key?: (row: T) => string;
  batch?: number;
  maxMs?: number;
}

export interface SweepResult {
  seen: number;
  failed: number;
  /** `false`: se cortó por tiempo y quedan elementos sin mirar. */
  finished: boolean;
}

/** Filtro de la página siguiente cuando el orden es `id` ascendente. */
export function afterId(after: string | undefined): { id?: { gt: string } } {
  return after ? { id: { gt: after } } : {};
}

const rowId = (row: unknown): string => String((row as { id: unknown }).id);

/**
 * Recorre TODO lo que cumple el filtro, página a página, y cada elemento una
 * sola vez aunque siga cumpliéndolo. `onPage` puede devolver `false` para parar.
 * Un error de `onPage` corta el repaso.
 *
 * Si no termina, lo escribe con `logger.error`: dentro de una tarea programada
 * cuenta como ejecución fallida y el super admin recibe el aviso.
 */
export async function sweepPages<T>(
  opts: SweepOptions<T>,
  onPage: (rows: T[]) => Promise<boolean | void>,
): Promise<Omit<SweepResult, 'failed'>> {
  const take = opts.batch ?? DEFAULT_BATCH;
  const key = opts.key ?? rowId;
  const deadline = Date.now() + (opts.maxMs ?? DEFAULT_MAX_MS);
  let after: string | undefined;
  let seen = 0;
  for (;;) {
    const rows = await opts.page(after, take);
    if (rows.length === 0) return { seen, finished: true };
    const last = key(rows[rows.length - 1]!);
    // Una página que no avanza daría vueltas sin fin.
    const stuck = last === after;
    const goOn = !stuck && (await onPage(rows)) !== false;
    if (!stuck) seen += rows.length;
    if (goOn && rows.length < take) return { seen, finished: true };
    if (!goOn || Date.now() >= deadline) {
      opts.logger.error(
        `Repaso de ${opts.task} sin terminar: quedan elementos por mirar (en esta pasada, unos ${seen}).`,
      );
      return { seen, finished: false };
    }
    after = last;
  }
}

/**
 * Como `sweepPages`, elemento a elemento: si uno falla, se anota y se sigue con
 * los demás (al final, un solo error con cuántos han fallado).
 */
export async function sweep<T>(
  opts: SweepOptions<T>,
  each: (row: T) => Promise<unknown>,
): Promise<SweepResult> {
  const key = opts.key ?? rowId;
  const deadline = Date.now() + (opts.maxMs ?? DEFAULT_MAX_MS);
  let seen = 0;
  let failed = 0;
  const { finished } = await sweepPages(opts, async (rows) => {
    for (const row of rows) {
      if (seen > 0 && Date.now() >= deadline) return false;
      seen += 1;
      try {
        await each(row);
      } catch (err) {
        failed += 1;
        opts.logger.warn(
          `Repaso de ${opts.task}: ${key(row)} ha fallado: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return true;
  });
  if (failed > 0) {
    opts.logger.error(`Repaso de ${opts.task}: ${failed} de ${seen} han fallado`);
  }
  return { seen, failed, finished };
}
