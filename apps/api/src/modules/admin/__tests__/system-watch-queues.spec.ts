import { queueProblems } from '../system-watch-queues';

const NOW = Date.UTC(2026, 11, 11, 12);
const MINUTE = 60_000;

function queue(overrides: Record<string, unknown> = {}) {
  return {
    name: 'payments',
    isPaused: async () => false,
    getFailed: async () => [],
    getWaitingCount: async () => 0,
    getWorkersCount: async () => 1,
    getJobs: async () => [],
    getActive: async () => [],
    ...overrides,
  } as never;
}

const check = async (q: never, workerDown = false) =>
  (await queueProblems({} as never, q, { workerDown, now: NOW })).map((p) => p.id);

describe('Vigilancia de las colas', () => {
  it('una cola al día no da nada', async () => {
    expect(await check(queue())).toEqual([]);
  });

  it('avisa si lo más antiguo lleva más de una hora esperando', async () => {
    const waiting = (age: number) =>
      queue({
        getWaitingCount: async () => 4,
        getJobs: async () => [{ attemptsMade: 0, timestamp: NOW - age, opts: {} }],
      });
    expect(await check(waiting(90 * MINUTE))).toEqual(['queue-waiting:payments']);
    expect(await check(waiting(5 * MINUTE))).toEqual([]);
  });

  it('cuenta también lo que espera con turno (webhooks)', async () => {
    const q = queue({
      getPrioritizedCount: async () => 3,
      getJobs: async (types: string[]) =>
        types[0] === 'prioritized'
          ? [{ attemptsMade: 0, timestamp: NOW - 90 * MINUTE, opts: {} }]
          : [],
    });
    expect(await check(q)).toEqual(['queue-waiting:payments']);
  });

  it('avisa de un trabajo atascado y de una cola que nadie atiende', async () => {
    const stuck = queue({ getActive: async () => [{ processedOn: NOW - 45 * MINUTE }] });
    expect(await check(stuck)).toEqual(['queue-stuck:payments']);
    const idle = queue({ getWaitingCount: async () => 2, getWorkersCount: async () => 0 });
    expect(await check(idle)).toEqual(['queue-idle:payments']);
  });

  it('avisa de un pico de fallos; con el worker caído, no repite que las colas se retrasan', async () => {
    const q = queue({
      getFailed: async () => [{ finishedOn: NOW - 10 * MINUTE }],
      getWaitingCount: async () => 9,
      getWorkersCount: async () => 0,
    });
    expect(await check(q, true)).toEqual(['queue-failures:payments']);
  });
});
