import { Logger } from '@nestjs/common';

type PuppeteerModule = typeof import('puppeteer');
type Browser = import('puppeteer').Browser;
type Page = import('puppeteer').Page;

/**
 * Puppeteer 25 solo se publica como ESM. Con `module: commonjs`, TypeScript
 * convierte `await import('puppeteer')` en `require()`, que Node 20 no admitía
 * para ESM (fallaban todos los PDF). `new Function` conserva el `import()` nativo
 * y no depende del `require()` de módulos ESM de las versiones nuevas.
 */
const nativeImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<PuppeteerModule>;

export async function loadPuppeteer(): Promise<PuppeteerModule['default']> {
  return (await nativeImport('puppeteer')).default;
}

/** Cuánto se deja abierto el navegador de los PDF sin usarse antes de cerrarlo. */
export const PDF_BROWSER_IDLE_MS = 60_000;
/** Páginas a la vez: cada una cuesta decenas de MB; el resto espera su turno. */
export const PDF_MAX_PAGES = 3;

/**
 * Un Chrome para generar PDF que se abre al primer uso y se cierra solo tras
 * `idleMs` sin ninguna página abierta (y al apagar la app). Antes cada servicio
 * de PDF dejaba su navegador abierto hasta parar el proceso: tras un mandato y
 * las facturas de una remesa, el API tenía dos Chrome de ~500 MB cada uno sin
 * usar, en un servidor de 4 GB.
 *
 * Puppeteer no instala sus propios manejadores de SIGTERM/SIGINT: el cierre lo
 * hace Nest (`enableShutdownHooks` → `onModuleDestroy` → `close`); con los de
 * Puppeteer el proceso seguía vivo tras la señal.
 */
export class IdlePdfBrowser {
  private readonly logger = new Logger(IdlePdfBrowser.name);
  private browserPromise: Promise<Browser> | null = null;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly idleMs = PDF_BROWSER_IDLE_MS,
    private readonly launcher: () => Promise<Browser> = launchPdfBrowser,
    private readonly maxPages = PDF_MAX_PAGES,
  ) {}

  /** Abre una página, ejecuta `fn` y la cierra; el navegador se reutiliza. */
  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    const { page, release } = await this.openPage();
    try {
      return await fn(page);
    } finally {
      await release();
    }
  }

  /**
   * Abre una página; `release` la cierra y, si ya no queda ninguna abierta,
   * programa el cierre del navegador. Llamar siempre a `release` (en un `finally`).
   */
  async openPage(): Promise<{ page: Page; release: () => Promise<void> }> {
    if (this.active < this.maxPages) this.active += 1;
    // El que termina le pasa su hueco (el contador no baja).
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.cancelIdleClose();
    let page: Page;
    try {
      const browser = await this.getBrowser();
      page = await browser.newPage();
    } catch (err) {
      this.done();
      throw err;
    }
    let released = false;
    return {
      page,
      release: async () => {
        if (released) return;
        released = true;
        await page.close().catch(() => undefined);
        this.done();
      },
    };
  }

  private done(): void {
    const next = this.waiting.shift();
    if (next) return next();
    this.active = Math.max(0, this.active - 1);
    if (this.active === 0) this.scheduleIdleClose();
  }

  /** ¿Hay un navegador abierto (o abriéndose)? */
  get isOpen(): boolean {
    return this.browserPromise !== null;
  }

  /** Cierra el navegador (al apagar o tras el tiempo sin uso). Se puede volver a abrir. */
  async close(): Promise<void> {
    this.cancelIdleClose();
    const pending = this.browserPromise;
    this.browserPromise = null;
    if (!pending) return;
    try {
      const browser = await pending;
      await browser.close();
    } catch {
      /* ya cerrado o no llegó a abrirse */
    }
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browserPromise) {
      try {
        const browser = await this.browserPromise;
        if (browser.connected) return browser;
      } catch (err) {
        this.logger.warn(`Navegador de PDF reiniciado: ${(err as Error).message}`);
      }
    }
    const launching = this.launcher();
    this.browserPromise = launching;
    launching
      .then((browser) =>
        browser.on('disconnected', () => {
          if (this.browserPromise === launching) this.browserPromise = null;
        }),
      )
      .catch(() => {
        if (this.browserPromise === launching) this.browserPromise = null;
      });
    return launching;
  }

  private scheduleIdleClose(): void {
    if (!this.browserPromise) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active === 0) void this.close();
    }, this.idleMs);
    // Que el temporizador no mantenga vivo el proceso.
    this.idleTimer.unref?.();
  }

  private cancelIdleClose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

async function launchPdfBrowser(): Promise<Browser> {
  const puppeteer = await loadPuppeteer();
  return puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
}

/** El navegador de todos los PDF del proceso: uno, con sus páginas contadas. */
export const sharedPdfBrowser = new IdlePdfBrowser();
