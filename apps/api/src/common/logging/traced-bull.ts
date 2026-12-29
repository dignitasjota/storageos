import { type Job, type Processor, Queue, Worker, type WorkerOptions } from 'bullmq';

import { logStore } from './request-context';

/**
 * Colas y workers que llevan el identificador de petición de quien encoló un
 * trabajo (en sus opciones, no en sus datos) hasta las líneas del registro de
 * quien lo ejecuta, también en el proceso `worker`.
 */
type Traced<T> = T & { requestId?: string };

function withTrace<T extends object>(opts: T | undefined): T | undefined {
  const requestId = logStore.getStore()?.requestId;
  return requestId ? ({ ...opts, requestId } as unknown as T) : opts;
}

export class TracedQueue extends Queue {
  override add(...[name, data, opts]: Parameters<Queue['add']>): ReturnType<Queue['add']> {
    return super.add(name, data, withTrace(opts));
  }

  override addBulk(jobs: Parameters<Queue['addBulk']>[0]): ReturnType<Queue['addBulk']> {
    return super.addBulk(
      jobs.map((job) => {
        const opts = withTrace(job.opts);
        return opts ? { ...job, opts } : job;
      }),
    );
  }
}

export function tracedProcessor(queue: string, processor: Processor): Processor {
  const run = (job: Job, ...rest: [token?: string, signal?: AbortSignal]) => {
    const data = job.data as { tenantId?: unknown } | null | undefined;
    return logStore.run(
      {
        queue,
        jobId: job.id,
        requestId: (job.opts as Traced<Job['opts']>).requestId,
        tenantId: typeof data?.tenantId === 'string' ? data.tenantId : undefined,
      },
      () => processor(job, ...rest),
    );
  };
  // BullMQ mira cuántos parámetros declara para pasarle la señal de cancelación.
  if (processor.length >= 3) {
    return (job: Job, token?: string, signal?: AbortSignal) => run(job, token, signal);
  }
  return run;
}

export class TracedWorker extends Worker {
  constructor(
    name: string,
    processor?: string | URL | null | Processor,
    opts?: WorkerOptions,
    ...rest: unknown[]
  ) {
    super(
      name,
      typeof processor === 'function' ? tracedProcessor(name, processor) : processor,
      opts,
      ...(rest as []),
    );
  }
}
