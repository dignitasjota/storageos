import { JOB_EXPIRED_REASON } from '@storageos/shared';

import { DunningProcessor } from '../dunning.processor';

describe('dunning: un recordatorio caducado queda trazado y no se ejecuta', () => {
  it('no llama a la acción, deja el motivo en el trabajo y devuelve ok:false', async () => {
    const dunning = { handleJob: jest.fn() };
    const processor = new DunningProcessor(dunning as never, {} as never);
    const job = {
      id: '9',
      name: 'execute-action',
      data: {},
      timestamp: Date.now() - 49 * 3_600_000,
      opts: { delay: 0 },
      log: jest.fn(async () => 1),
    };
    await expect(processor.process(job as never)).resolves.toEqual({ ok: false });
    expect(dunning.handleJob).not.toHaveBeenCalled();
    expect(job.log).toHaveBeenCalledWith(JOB_EXPIRED_REASON);
  });

  it('un trabajo reciente sí se ejecuta', async () => {
    const dunning = { handleJob: jest.fn(async () => ({ ok: true })) };
    const processor = new DunningProcessor(dunning as never, {} as never);
    const job = {
      id: '10',
      name: 'execute-action',
      data: { x: 1 },
      timestamp: Date.now(),
      opts: {},
      log: jest.fn(),
    };
    await expect(processor.process(job as never)).resolves.toEqual({ ok: true });
    expect(dunning.handleJob).toHaveBeenCalledWith('execute-action', { x: 1 });
  });
});
