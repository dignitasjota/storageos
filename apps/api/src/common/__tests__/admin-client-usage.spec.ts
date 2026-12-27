import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import * as ts from 'typescript';

/**
 * `PrismaAdminService` se salta RLS: con él, el aislamiento entre tenants solo
 * lo da el `where` de cada consulta. Esta prueba no deja que eso crezca sin que
 * alguien lo decida:
 *  - un fichero nuevo que use el cliente administrador tiene que anotarse;
 *  - en cada fichero no puede haber más consultas sin `tenantId` sobre tablas de
 *    tenant que las que había.
 *
 * Para una consulta nueva: usa `PrismaService.withTenant`, el cliente atado al
 * tenant (`admin.forTenant(tenantId)`) o pon `tenantId` en el `where`/`data`. Si de verdad tiene que cruzar tenants (un repaso, un webhook),
 * regenera la lista con `UPDATE_ADMIN_BASELINE=1 pnpm -F api test
 * admin-client-usage` y explícalo en la PR.
 */
const SRC = resolve(__dirname, '../..');
const SCHEMA = resolve(__dirname, '../../../../../packages/database/prisma/schema.prisma');
const BASELINE = resolve(__dirname, 'admin-client-usage.baseline.json');

const CLIENT = 'PrismaAdminService';
const OPERATIONS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
]);

/** Modelos con columna `tenantId`, con el nombre que usa el cliente. */
function tenantModels(): Set<string> {
  const models = new Set<string>();
  for (const block of readFileSync(SCHEMA, 'utf8').matchAll(/^model (\w+) \{$([\s\S]*?)^\}$/gm)) {
    const [, name, body] = block;
    if (name && body && /^\s+tenantId\s+String/m.test(body)) {
      models.add(name[0]!.toLowerCase() + name.slice(1));
    }
  }
  return models;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === '__tests__' ? [] : sources(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

/** Cuántas consultas de un fichero van a una tabla de tenant sin nombrar `tenantId`. */
function unscopedQueries(code: string, models: Set<string>): number {
  const file = ts.createSourceFile('f.ts', code, ts.ScriptTarget.Latest, true);
  // Nombres con los que el fichero se refiere al cliente administrador.
  const clients = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (
      (ts.isParameter(node) || ts.isPropertyDeclaration(node)) &&
      node.type?.getText(file) === CLIENT
    ) {
      clients.add(node.name.getText(file));
    }
    ts.forEachChild(node, collect);
  };
  collect(file);

  let count = 0;
  const isClient = (node: ts.Expression, extra: Set<string>): boolean => {
    const text = node.getText(file).replace(/^this\./, '');
    return clients.has(text) || extra.has(text);
  };
  const visit = (node: ts.Node, transaction: Set<string>): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: target, name } = node.expression;
      // Dentro de `admin.$transaction(async (tx) => …)`, `tx` también se salta RLS.
      if (name.text === '$transaction' && isClient(target, transaction)) {
        const callback = node.arguments[0];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          const param = callback.parameters[0]?.name.getText(file);
          if (param) {
            visit(callback.body, new Set([...transaction, param]));
            return;
          }
        }
      }
      if (
        OPERATIONS.has(name.text) &&
        ts.isPropertyAccessExpression(target) &&
        models.has(target.name.text) &&
        isClient(target.expression, transaction) &&
        !/\btenantId\b/.test(node.arguments.map((a) => a.getText(file)).join())
      ) {
        count += 1;
      }
    }
    ts.forEachChild(node, (child) => visit(child, transaction));
  };
  visit(file, new Set());
  return count;
}

describe('uso del cliente administrador', () => {
  const models = tenantModels();
  const actual: Record<string, number> = {};
  for (const path of sources(SRC)) {
    const code = readFileSync(path, 'utf8');
    if (!code.includes(CLIENT)) continue;
    actual[relative(SRC, path)] = unscopedQueries(code, models);
  }

  if (process.env.UPDATE_ADMIN_BASELINE === '1') {
    const sorted = Object.fromEntries(
      Object.entries(actual).sort(([a], [b]) => a.localeCompare(b)),
    );
    writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
  }
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, number>;

  it('reconoce las consultas sin tenant', () => {
    const code = `
      class S {
        constructor(private readonly admin: PrismaAdminService) {}
        async run(id: string, tenantId: string) {
          await this.admin.invoice.findUnique({ where: { id } });
          await this.admin.invoice.findUnique({ where: { id, tenantId } });
          await this.admin.$transaction(async (tx) => tx.contract.update({ where: { id } }));
          await this.admin.tenant.findUnique({ where: { id } });
          // Atado al tenant: no cuentan.
          await this.admin.forTenant(tenantId).invoice.findUnique({ where: { id } });
          await this.admin
            .forTenant(tenantId)
            .$transaction(async (tx) => tx.contract.update({ where: { id } }));
          const db = this.admin.forTenant(tenantId);
          await db.invoice.findUnique({ where: { id } });
        }
      }`;
    expect(unscopedQueries(code, models)).toBe(2);
  });

  it('ningún fichero nuevo usa el cliente administrador sin anotarse', () => {
    expect(Object.keys(actual).filter((f) => !(f in baseline))).toEqual([]);
  });

  it('ningún fichero tiene más consultas sin tenant que antes', () => {
    const grown = Object.entries(actual)
      .filter(([file, count]) => file in baseline && count > baseline[file]!)
      .map(([file, count]) => `${file}: ${baseline[file]} → ${count}`);
    expect(grown).toEqual([]);
  });
});
