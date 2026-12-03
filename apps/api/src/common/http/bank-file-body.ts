import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * Rutas que reciben un fichero del banco como texto dentro del JSON (la
 * respuesta pain.002 a una remesa SEPA): un fichero real con cientos de adeudos
 * pasa de los 100 KB del resto de la API. Con o sin `/v1`.
 */
export const BANK_FILE_BODY_PATHS = new RegExp(
  '^/(?:v\\d+/)?(?:' +
    [
      'admin/platform-sepa/remittances/bank-response(?:/preview)?',
      'sepa/remittances/bank-response',
    ].join('|') +
    ')/?$',
);

export const BANK_FILE_BODY_LIMIT = '6mb';

export function isBankFileBodyPath(method: string, url: string): boolean {
  if (method !== 'POST') return false;
  return BANK_FILE_BODY_PATHS.test(url.split('?')[0] ?? '');
}

/** Parser JSON con el límite de los ficheros del banco, solo para esas rutas. */
export function bankFileJsonParser() {
  const parser = json({ limit: BANK_FILE_BODY_LIMIT });
  return (req: Request, res: Response, next: NextFunction) =>
    isBankFileBodyPath(req.method, req.originalUrl ?? req.url) ? parser(req, res, next) : next();
}
