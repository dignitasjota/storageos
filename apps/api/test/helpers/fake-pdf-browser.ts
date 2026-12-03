import { PlatformInvoicesService } from '../../src/modules/billing-saas/platform-invoices.service';

import type { INestApplication } from '@nestjs/common';

/**
 * Chromium simulado para los PDF de las facturas de suscripción. En las e2e
 * Puppeteer se carga con `import()` y, tras la primera suite del proceso, el
 * módulo queda ligado a un entorno de Jest ya cerrado («Test environment has
 * been torn down»): sin esto el PDF falla según el orden de las suites. El
 * PDF de mentira se sube de verdad a MinIO (lo que se prueba es la subida).
 */
export function fakePlatformPdfBrowser(app: INestApplication): jest.SpyInstance {
  const page = {
    setContent: async () => undefined,
    pdf: async () => Buffer.from('%PDF-1.4\n% factura de prueba\n%%EOF\n'),
    close: async () => undefined,
  };
  // El servicio usa un `IdlePdfBrowser` (se cierra solo tras un minuto sin uso):
  // se sustituye la página que abre.
  const service = app.get(PlatformInvoicesService) as unknown as {
    pdfBrowser: { openPage: () => Promise<unknown> };
  };
  return jest
    .spyOn(service.pdfBrowser, 'openPage')
    .mockResolvedValue({ page, release: async () => undefined });
}
