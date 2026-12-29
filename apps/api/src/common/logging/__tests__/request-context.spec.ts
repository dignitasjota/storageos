import { logContext, logStore, requestLogFields, setLogActor } from '../request-context';
import { tracedProcessor } from '../traced-bull';

import type { Job } from 'bullmq';

describe('contexto del registro', () => {
  it('lee el negocio y el usuario de la petición cuando ya los hay', () => {
    const req = { id: 'abc', user: undefined as { sub: string; tenantId: string } | undefined };
    logStore.run({ requestId: 'abc', req: req as never }, () => {
      expect(logContext()).toEqual({ requestId: 'abc' });
      req.user = { sub: 'u1', tenantId: 't1' };
      expect(logContext()).toEqual({ requestId: 'abc', tenantId: 't1', userId: 'u1' });
    });
    expect(requestLogFields(req as never)).toEqual({
      requestId: 'abc',
      tenantId: 't1',
      userId: 'u1',
    });
    expect(logContext()).toEqual({});
  });

  it('suma la sesión del área de clientes', () => {
    logStore.run({ requestId: 'abc' }, () => {
      setLogActor({ tenantId: 't1', customerId: 'c1' });
      expect(logContext()).toEqual({ requestId: 'abc', tenantId: 't1', customerId: 'c1' });
    });
  });

  it('el trabajo registra la petición que lo encoló y su negocio', async () => {
    let seen: Record<string, string> = {};
    const processor = tracedProcessor('email', async () => {
      seen = logContext();
    });
    await processor({
      id: '7',
      data: { tenantId: 't1' },
      opts: { requestId: 'abc' },
    } as never as Job);
    expect(seen).toEqual({ queue: 'email', jobId: '7', requestId: 'abc', tenantId: 't1' });
    await processor({ id: '8', data: null, opts: {} } as never as Job);
    expect(seen).toEqual({ queue: 'email', jobId: '8' });
  });
});
