import { Injectable, OnModuleDestroy } from '@nestjs/common';

import { IdlePdfBrowser } from '../puppeteer';

/**
 * Convierte el HTML del mandato firmado en PDF (Puppeteer, como los contratos).
 * Se genera al descargarlo: la constancia vive en la base de datos. El
 * navegador se cierra solo tras un rato sin uso.
 */
@Injectable()
export class SepaMandatePdfService implements OnModuleDestroy {
  private readonly browser = new IdlePdfBrowser();

  render(html: string): Promise<Buffer> {
    return this.browser.withPage(async (page) => {
      await page.setContent(html, { waitUntil: 'load' });
      const pdf = await page.pdf({ format: 'A4', printBackground: true });
      return Buffer.from(pdf);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.browser.close();
  }
}
