import { IdlePdfBrowser } from '../puppeteer';

type Browser = import('puppeteer').Browser;

/** Navegador falso: cuenta lanzamientos, páginas y cierres. */
function fakeLauncher() {
  const stats = { launched: 0, closed: 0, pagesOpen: 0 };
  const launcher = async (): Promise<Browser> => {
    stats.launched += 1;
    let connected = true;
    const browser = {
      get connected() {
        return connected;
      },
      on: () => browser,
      newPage: async () => {
        stats.pagesOpen += 1;
        return {
          close: async () => {
            stats.pagesOpen -= 1;
          },
        };
      },
      close: async () => {
        connected = false;
        stats.closed += 1;
      },
    };
    return browser as unknown as Browser;
  };
  return { stats, launcher };
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('IdlePdfBrowser', () => {
  it('reutiliza el navegador y lo cierra solo tras el tiempo sin uso', async () => {
    const { stats, launcher } = fakeLauncher();
    const pool = new IdlePdfBrowser(30, launcher);
    await pool.withPage(async () => 'a');
    await pool.withPage(async () => 'b');
    expect(stats.launched).toBe(1);
    expect(pool.isOpen).toBe(true);
    expect(stats.pagesOpen).toBe(0);
    await tick(60);
    expect(stats.closed).toBe(1);
    expect(pool.isOpen).toBe(false);
    // Se vuelve a abrir al siguiente PDF.
    await pool.withPage(async () => 'c');
    expect(stats.launched).toBe(2);
    await pool.close();
    expect(stats.closed).toBe(2);
  });

  it('no cierra mientras hay una página abierta', async () => {
    const { stats, launcher } = fakeLauncher();
    const pool = new IdlePdfBrowser(20, launcher);
    const { release } = await pool.openPage();
    await pool.withPage(async () => undefined);
    await tick(50);
    expect(stats.closed).toBe(0);
    await release();
    await release(); // dos veces no descuenta de más
    await tick(50);
    expect(stats.closed).toBe(1);
  });

  it('libera la página aunque falle el PDF y close() es idempotente', async () => {
    const { stats, launcher } = fakeLauncher();
    const pool = new IdlePdfBrowser(1_000, launcher);
    await expect(
      pool.withPage(async () => {
        throw new Error('fallo');
      }),
    ).rejects.toThrow('fallo');
    expect(stats.pagesOpen).toBe(0);
    await pool.close();
    await pool.close();
    expect(stats.closed).toBe(1);
  });

  it('si el navegador se cae, abre otro', async () => {
    const { stats, launcher } = fakeLauncher();
    const pool = new IdlePdfBrowser(1_000, launcher);
    await pool.withPage(async () => undefined);
    // Simula una caída: el navegador deja de estar conectado.
    const internal = pool as unknown as { browserPromise: Promise<Browser> };
    await (await internal.browserPromise).close();
    await pool.withPage(async () => undefined);
    expect(stats.launched).toBe(2);
    await pool.close();
  });

  it('no abre más páginas a la vez que su tope: la siguiente espera su turno', async () => {
    const page = { close: jest.fn().mockResolvedValue(undefined) };
    const browser = {
      connected: true,
      on: jest.fn(),
      close: jest.fn(),
      newPage: jest.fn().mockResolvedValue(page),
    };
    const pool = new IdlePdfBrowser(1_000, jest.fn().mockResolvedValue(browser), 2);
    const first = await pool.openPage();
    await pool.openPage();
    let third = false;
    const waiting = pool.openPage().then((p) => {
      third = true;
      return p;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(third).toBe(false);
    await first.release();
    await waiting;
    expect(browser.newPage).toHaveBeenCalledTimes(3);
    await pool.close();
  });
});
