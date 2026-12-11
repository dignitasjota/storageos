import type { Job, Queue } from 'bullmq';

const PAGE = 100;
/** Los fallidos que se conservan por cola, como mucho. */
const MAX_SCAN = 5000;

/** Cuándo falló un trabajo (ms). */
export const jobFailedAt = (job: Job): number =>
  job?.finishedOn ?? job?.processedOn ?? job?.timestamp ?? 0;

/**
 * Los trabajos que han fallado desde `since`, del más reciente al más antiguo.
 * Se leen por páginas y se para al llegar a lo anterior: no hace falta traer
 * (con sus datos) los miles que pueda haber guardados.
 */
export async function failedJobsSince(queue: Queue, since: number, max = MAX_SCAN): Promise<Job[]> {
  const found: Job[] = [];
  for (let start = 0; start < max; start += PAGE) {
    const page = await queue.getFailed(start, Math.min(start + PAGE, max) - 1);
    // Un trabajo borrado entre leer la lista y leer sus datos llega vacío.
    const jobs = page.filter((job): job is Job => !!job);
    const recent = jobs.filter((job) => jobFailedAt(job) >= since);
    found.push(...recent);
    if (page.length < PAGE || recent.length < jobs.length) break;
  }
  return found;
}
