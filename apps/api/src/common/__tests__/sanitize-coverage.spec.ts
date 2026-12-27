import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REDACTED, sanitizeUrl } from '../logging/sanitize';

/**
 * Toda ruta con un token (del API o del web) tiene que salir tapada en los
 * registros. Se leen los controladores y las páginas: una ruta nueva sin tapar
 * hace fallar esta prueba.
 */
const API_SRC = join(__dirname, '../..');
const WEB_APP = join(__dirname, '../../../../web/src/app');
const SECRET = 'tok3nSecreto.Zx9_abc-123';

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

/** Rutas `GET /public/invoices/:token/pdf` sacadas de los decoradores. */
function apiTokenRoutes(): string[] {
  const routes = new Set<string>();
  for (const file of walk(API_SRC).filter((f) => /\.controllers?\.ts$/.test(f))) {
    const parts = readFileSync(file, 'utf8').split(/(?=@Controller\()/);
    for (const part of parts.slice(1)) {
      const base = /^@Controller\(\s*(?:\{\s*path:\s*)?['"]([^'"]*)['"]/.exec(part)?.[1] ?? '';
      for (const m of part.matchAll(/@(?:Get|Post|Put|Patch|Delete)\(\s*['"]([^'"]*)['"]/g)) {
        const route = `/${base}/${m[1]}`.replace(/\/+/g, '/');
        if (/:\w*token\b/i.test(route)) routes.add(route);
      }
    }
  }
  return [...routes].sort();
}

/** Páginas del web con `[token]` en la ruta (sin los grupos `(public)`). */
function webTokenRoutes(): string[] {
  return walk(WEB_APP)
    .filter((f) => /\[\w*token\]/i.test(f) && /\/page\.tsx$/.test(f))
    .map((f) =>
      f
        .slice(WEB_APP.length)
        .replace(/\/page\.tsx$/, '')
        .replace(/\/\([^)]*\)/g, ''),
    )
    .sort();
}

const fill = (route: string) =>
  route.replace(/(:\w*token\b|\[\w*token\])/gi, SECRET).replace(/:\w+|\[\w+\]/g, 'demo');

describe('saneado de las rutas con token', () => {
  const api = apiTokenRoutes();
  const web = webTokenRoutes();

  it('encuentra las rutas', () => {
    expect(api.length).toBeGreaterThan(20);
    expect(web.length).toBeGreaterThan(10);
  });

  it.each(api)('API %s', (route) => {
    for (const url of [fill(route), `/v1${fill(route)}`, `${fill(route)}?download=1`]) {
      expect(sanitizeUrl(url)).not.toContain(SECRET);
      expect(sanitizeUrl(url)).toContain(REDACTED);
    }
  });

  it.each(web)('web %s', (route) => {
    for (const url of [fill(route), `https://ejemplo.test${fill(route)}/l/en`]) {
      expect(sanitizeUrl(url)).not.toContain(SECRET);
    }
  });

  it.each([
    '/v1/public/offers/abc/open?sig=' + SECRET,
    '/casos-de-exito/uno?preview=' + SECRET,
    '/book/demo?hold=' + SECRET,
    '/v1/admin/seo/sistrix/callback?state=' + SECRET,
    'https://files.test/b/k.pdf?X-Amz-Credential=a&X-Amz-Signature=' + SECRET,
  ])('parámetro %s', (url) => {
    expect(sanitizeUrl(url)).not.toContain(SECRET);
  });
});
