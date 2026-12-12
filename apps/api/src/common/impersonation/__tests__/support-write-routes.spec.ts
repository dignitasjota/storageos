import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import * as ts from 'typescript';

import {
  SUPPORT_DATA_EXPORT_READS,
  SUPPORT_IDENTITY_FILE_READS,
  SUPPORT_WRITE_ROUTES,
} from '../support-write-routes';

/**
 * La lista de lo que el soporte puede hacer entrando en una cuenta es cerrada:
 * toda ruta del panel de un negocio que cambia algo tiene que estar clasificada.
 *
 * Si esta prueba falla al añadir una ruta, ponla en `support-write-routes.ts`:
 * `allow` solo si no crea un acceso que dure más que la sesión, no enseña ni
 * genera un secreto o un enlace de acceso, firma o pago, y no compromete dinero
 * ni condiciones en nombre del negocio.
 */
const SRC = join(__dirname, '../../..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sources(join(dir, e.name));
    return e.name.endsWith('.ts') ? [join(dir, e.name)] : [];
  });
}

/** Rutas que piden la sesión de un negocio (las `@Public` no). */
function tenantRoutes(methods: RegExp) {
  const routes: string[] = [];
  const inherited: string[] = [];
  for (const path of sources(SRC)) {
    const text = readFileSync(path, 'utf8');
    if (!text.includes('@Controller')) continue;
    const file = relative(SRC, path);
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const decorators = (node: ts.HasDecorators) =>
      (ts.getDecorators(node) ?? []).map((d) => d.expression.getText(sf));
    const isPublic = (list: string[]) => list.some((d) => d.startsWith('Public('));
    sf.forEachChild((node) => {
      if (!ts.isClassDeclaration(node) || !node.name) return;
      const own = decorators(node);
      if (!own.some((d) => d.startsWith('Controller('))) return;
      if (node.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) {
        inherited.push(node.name.text);
      }
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const list = decorators(member);
        if (!list.some((d) => methods.test(d))) continue;
        if (isPublic(own) || isPublic(list)) continue;
        routes.push(`${node.name.text}.${member.name.getText(sf)}`);
      }
    });
  }
  return { routes, inherited };
}

describe('lista cerrada de lo que el soporte puede cambiar', () => {
  const { routes, inherited } = tenantRoutes(/^(Post|Put|Patch|Delete|All)\(/);
  const listed = Object.entries(SUPPORT_WRITE_ROUTES).flatMap(([controller, rules]) =>
    Object.values(rules).flatMap((handlers) => handlers.map((h) => `${controller}.${h}`)),
  );

  it('encuentra las rutas del panel', () => {
    expect(routes.length).toBeGreaterThan(700);
  });

  it('toda ruta que cambia algo está clasificada', () => {
    const known = new Set(listed);
    expect(routes.filter((r) => !known.has(r))).toEqual([]);
  });

  it('la lista no nombra rutas que ya no existen', () => {
    const real = new Set(routes);
    expect(listed.filter((r) => !real.has(r))).toEqual([]);
  });

  it('las lecturas que se bloquean existen', () => {
    // Si se renombra el método, el bloqueo dejaría de aplicarse sin avisar.
    const reads = new Set(tenantRoutes(/^Get\(/).routes);
    expect(
      [...SUPPORT_DATA_EXPORT_READS, ...SUPPORT_IDENTITY_FILE_READS].filter((r) => !reads.has(r)),
    ).toEqual([]);
  });

  it('cada ruta tiene una sola clasificación', () => {
    expect(listed.filter((r, i) => listed.indexOf(r) !== i)).toEqual([]);
  });

  it('las clasificaciones se pueden identificar por controlador y método', () => {
    // Dos clases con el mismo nombre y un método de escritura homónimo
    // compartirían regla, y las rutas heredadas de otra clase no las vería esta
    // prueba.
    expect(routes.filter((r, i) => routes.indexOf(r) !== i)).toEqual([]);
    expect(inherited).toEqual([]);
  });
});
