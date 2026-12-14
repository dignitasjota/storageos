import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * Rutas que reciben un fichero de importación (CSV o Excel en base64) dentro
 * del JSON. Con los 100 KB del resto de la API, un fichero algo grande (o unas
 * pocas entradas de blog largas) daba 413. Con o sin `/v1`.
 */
export const IMPORT_FILE_BODY_PATHS = new RegExp(
  '^/(?:v\\d+/)?(?:' +
    ['imports/[a-z-]+/(?:preview|commit)', 'admin/platform/blog/import/(?:preview|commit)'].join(
      '|',
    ) +
    ')/?$',
);

/** El texto admite 2.000.000 caracteres; en UTF-8 o en base64 ocupa más. */
export const IMPORT_FILE_BODY_LIMIT = '8mb';

export function isImportFileBodyPath(method: string, url: string): boolean {
  if (method !== 'POST') return false;
  return IMPORT_FILE_BODY_PATHS.test(url.split('?')[0] ?? '');
}

/** Parser JSON con el límite de los ficheros de importación, solo para esas rutas. */
export function importFileJsonParser() {
  const parser = json({ limit: IMPORT_FILE_BODY_LIMIT });
  return (req: Request, res: Response, next: NextFunction) =>
    isImportFileBodyPath(req.method, req.originalUrl ?? req.url) ? parser(req, res, next) : next();
}
