import { DelayedError, type Job } from 'bullmq';

import { BillingRecurringProcessor } from '../billing-recurring.processor';

const ORIGINAL = { ...process.env };

function makeJob(name: string) {
  return {
    id: '42',
    name,
    data: {},
    attemptsMade: 0,
    log: jest.fn(async () => 1),
    moveToDelayed: jest.fn(async () => undefined),
  } as unknown as Job & { log: jest.Mock; moveToDelayed: jest.Mock };
}

function makeProcessor() {
  const jobs = {
    processGenerateRecurring: jest.fn(async () => ({ created: 3 })),
    dailyEnqueueAll: jest.fn(),
  };
  const pdf = { ensure: jest.fn(async () => undefined), generate: jest.fn(async () => undefined) };
  const processor = new BillingRecurringProcessor(jobs as never, pdf as never);
  return { processor, jobs, pdf };
}

describe('billing en modo recuperación', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL };
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_QUEUE_ALLOWLIST;
  });
  afterEach(() => {
    process.env = { ...ORIGINAL };
  });

  it('en modo normal la facturación recurrente se ejecuta', async () => {
    const { processor, jobs } = makeProcessor();
    const job = makeJob('generate-recurring');
    await expect(processor.process(job, 'tok')).resolves.toEqual({ created: 3 });
    expect(jobs.processGenerateRecurring).toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('en recuperación la facturación recurrente NO se ejecuta: se aplaza con el token, sin completarse ni fallar', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'billing';
    const { processor, jobs } = makeProcessor();
    const job = makeJob('generate-recurring');
    const before = Date.now();
    await expect(processor.process(job, 'tok-1')).rejects.toBeInstanceOf(DelayedError);
    expect(jobs.processGenerateRecurring).not.toHaveBeenCalled();
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [until, token] = job.moveToDelayed.mock.calls[0] as [number, string];
    expect(token).toBe('tok-1');
    expect(until - before).toBeGreaterThanOrEqual(6 * 60 * 60 * 1000 - 1000);
    expect(job.log).toHaveBeenCalled();
  });

  it('el PDF autorizado sí se genera con billing permitido', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'billing';
    const { processor, pdf } = makeProcessor();
    const job = makeJob('invoice-pdf');
    await processor.process(job, 'tok');
    expect(pdf.ensure).toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('con plan inválido, incluso el PDF se aplaza', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'foo';
    const { processor, pdf } = makeProcessor();
    const job = makeJob('invoice-pdf');
    await expect(processor.process(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(pdf.ensure).not.toHaveBeenCalled();
  });

  it('sin token de lock no se puede mover: falla sin ejecutar y sin tocar el trabajo', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'none';
    const { processor, jobs } = makeProcessor();
    const job = makeJob('generate-recurring');
    await expect(processor.process(job)).rejects.toThrow('recovery_blocked_without_lock_token');
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(jobs.processGenerateRecurring).not.toHaveBeenCalled();
  });
});
