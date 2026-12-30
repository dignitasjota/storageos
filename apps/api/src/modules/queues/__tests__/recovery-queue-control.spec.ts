import { parseRecoveryWorkerPlan } from '../../../config/recovery-worker';
import {
  planQueueActions,
  recoveryPauseMarkerKey,
  redisConnectionFromEnv,
  type QueueState,
} from '../recovery-queue-control';

const plan = (vars: Record<string, string>) => parseRecoveryWorkerPlan(vars as NodeJS.ProcessEnv);
const states = (list: Array<Partial<QueueState> & { queue: QueueState['queue'] }>): QueueState[] =>
  list.map((s) => ({ paused: false, ownMarker: false, ...s }));
const byQueue = (actions: ReturnType<typeof planQueueActions>, q: string) =>
  actions.find((a) => a.queue === q)!;

describe('planQueueActions', () => {
  it('modo normal: solo deshace las pausas que dejó la recuperación', () => {
    const actions = planQueueActions(
      { active: false },
      states([
        { queue: 'email', paused: true, ownMarker: true },
        { queue: 'billing', paused: true, ownMarker: false },
        { queue: 'dunning', paused: false, ownMarker: false },
      ]),
    );
    expect(byQueue(actions, 'email')).toEqual({
      queue: 'email',
      action: 'resume',
      setMarker: false,
      clearMarker: true,
    });
    expect(byQueue(actions, 'billing')).toEqual({
      queue: 'billing',
      action: 'keep',
      setMarker: false,
      clearMarker: false,
    });
    expect(byQueue(actions, 'dunning').action).toBe('keep');
  });

  it('cola autorizada pausada por nosotros → se reanuda y se borra el marcador', () => {
    const p = plan({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'billing' });
    const a = byQueue(
      planQueueActions(p, states([{ queue: 'billing', paused: true, ownMarker: true }])),
      'billing',
    );
    expect(a).toEqual({ queue: 'billing', action: 'resume', setMarker: false, clearMarker: true });
  });

  it('cola autorizada pausada por OTRO motivo → no se toca', () => {
    const p = plan({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'billing' });
    const a = byQueue(
      planQueueActions(p, states([{ queue: 'billing', paused: true, ownMarker: false }])),
      'billing',
    );
    expect(a.action).toBe('keep');
    expect(a.clearMarker).toBe(false);
  });

  it('cola no autorizada sin pausar → se pausa y se marca como nuestra', () => {
    const p = plan({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'billing' });
    const a = byQueue(planQueueActions(p, states([{ queue: 'email' }])), 'email');
    expect(a).toEqual({ queue: 'email', action: 'pause', setMarker: true, clearMarker: false });
  });

  it('cola no autorizada ya pausada por otro → no se reclama ni se marca', () => {
    const p = plan({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'none' });
    const a = byQueue(
      planQueueActions(p, states([{ queue: 'email', paused: true, ownMarker: false }])),
      'email',
    );
    expect(a).toEqual({ queue: 'email', action: 'keep', setMarker: false, clearMarker: false });
  });

  it('plan inválido pausa todas las colas', () => {
    const p = plan({ RECOVERY_WORKER_MODE: 'true' });
    const actions = planQueueActions(p, states([{ queue: 'billing' }, { queue: 'payments' }]));
    expect(actions.every((a) => a.action === 'pause' && a.setMarker)).toBe(true);
  });

  it('none pausa todas las colas', () => {
    const p = plan({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'none' });
    const actions = planQueueActions(p, states([{ queue: 'billing' }, { queue: 'verifactu' }]));
    expect(actions.every((a) => a.action === 'pause')).toBe(true);
  });
});

describe('utilidades', () => {
  it('la clave de marcador es propia y por cola', () => {
    expect(recoveryPauseMarkerKey('billing')).toBe('recovery:paused-by-us:billing');
  });

  it('la conexión sale de las variables del proceso con valores por defecto', () => {
    expect(redisConnectionFromEnv({} as NodeJS.ProcessEnv)).toEqual({
      host: 'localhost',
      port: 6379,
      db: 0,
    });
    expect(
      redisConnectionFromEnv({
        REDIS_HOST: 'redis',
        REDIS_PORT: '6380',
        REDIS_DB: '2',
        REDIS_PASSWORD: 'p',
      } as NodeJS.ProcessEnv),
    ).toEqual({ host: 'redis', port: 6380, db: 2, password: 'p' });
  });
});
