import { afterId, sweep, sweepPages } from '../sweep';

import type { Logger } from '@nestjs/common';

type Row = { id: string; done?: boolean };

const rowsOf = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(6, '0') }));

function fake(rows: Row[]) {
  const logger = { warn: jest.fn(), error: jest.fn() };
  const page = jest.fn(async (after: string | undefined, take: number) => {
    const { id } = afterId(after);
    return rows.filter((r) => !r.done && (!id || r.id > id.gt)).slice(0, take);
  });
  return { logger, opts: { logger: logger as unknown as Logger, task: 'pruebas', page } };
}

describe('sweep', () => {
  afterEach(() => jest.restoreAllMocks());

  it('mira todos una vez, salgan o no del filtro al tratarlos', async () => {
    for (const leaves of [true, false]) {
      const rows = rowsOf(1_003);
      const { opts, logger } = fake(rows);
      const seen: string[] = [];
      const res = await sweep({ ...opts, batch: 100 }, async (r) => {
        seen.push(r.id);
        r.done = leaves;
      });
      expect(res).toEqual({ seen: 1_003, failed: 0, finished: true });
      expect(new Set(seen).size).toBe(1_003);
      expect(logger.error).not.toHaveBeenCalled();
    }
  });

  it('un elemento que falla siempre no frena a los demás ni da vueltas, y se avisa', async () => {
    const rows = rowsOf(250);
    const { opts, logger } = fake(rows);
    const tries = new Map<string, number>();
    const res = await sweep({ ...opts, batch: 50 }, async (r) => {
      tries.set(r.id, (tries.get(r.id) ?? 0) + 1);
      if (Number(r.id) < 60) throw new Error('roto');
      r.done = true;
    });
    expect(res).toEqual({ seen: 250, failed: 60, finished: true });
    expect([...tries.values()].every((n) => n === 1)).toBe(true);
    expect(rows.filter((r) => r.done)).toHaveLength(190);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('avisa si se queda sin tiempo', async () => {
    const { opts, logger } = fake(rowsOf(500));
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const res = await sweep({ ...opts, batch: 100, maxMs: 1_000 }, async () => {
      now += 10;
    });
    expect(res.finished).toBe(false);
    expect(res.seen).toBe(100);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('sin terminar'));
  });

  it('se corta (y avisa) con una página que no avanza', async () => {
    const same = rowsOf(10);
    const { opts, logger } = fake([]);
    const res = await sweepPages({ ...opts, batch: 10, page: async () => same }, async () => {});
    expect(res).toEqual({ seen: 10, finished: false });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('por páginas, un error corta el repaso', async () => {
    const { opts } = fake(rowsOf(30));
    await expect(
      sweepPages({ ...opts, batch: 10 }, async () => {
        throw new Error('sin cola');
      }),
    ).rejects.toThrow('sin cola');
    expect(opts.page).toHaveBeenCalledTimes(1);
  });
});
