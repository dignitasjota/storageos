import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { createPrismaClient } from '../src/prisma-client';

/**
 * Objetos de la base de datos que Prisma no sabe representar: índices parciales
 * o de expresión, índices y claves ajenas escritos a mano, EXCLUDE, CHECK,
 * disparadores, funciones, columnas generadas y políticas RLS. De ellos
 * dependen, entre otras, las garantías contra el doble cobro, la doble
 * ocupación y la numeración repetida, y nada más avisa si una migración los
 * borra o los cambia.
 *
 * Si la prueba falla tras añadir una migración y el cambio es intencionado,
 * regenera el inventario y revisa su diff antes de confirmarlo:
 *
 *   UPDATE_SQL_INVENTORY=1 pnpm -F @storageos/database test sql-only-objects
 */

const INVENTORY_PATH = resolve(__dirname, 'sql-inventory', 'sql-only-objects.txt');
const PACKAGE_DIR = resolve(__dirname, '..');

const admin = createPrismaClient();

afterAll(async () => {
  await admin.$disconnect();
});

/** Nombres que Prisma crearía por sí mismo a partir de schema.prisma. */
function prismaDeclaredNames(): { indexes: Set<string>; foreignKeys: Set<string> } {
  const script = execFileSync(
    resolve(PACKAGE_DIR, 'node_modules', '.bin', 'prisma'),
    [
      'migrate',
      'diff',
      '--from-empty',
      '--to-schema-datamodel',
      'prisma/schema.prisma',
      '--script',
    ],
    { cwd: PACKAGE_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const names = (pattern: RegExp) => new Set([...script.matchAll(pattern)].map((m) => m[1]!));
  return {
    indexes: names(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g),
    foreignKeys: names(/ADD CONSTRAINT "([^"]+)" FOREIGN KEY/g),
  };
}

interface Row {
  kind: string;
  table_name: string;
  name: string;
  definition: string;
  always: boolean;
}

async function readCatalog(): Promise<string[]> {
  const rows = await admin.$queryRaw<Row[]>`
    SELECT 'index' AS kind, t.relname::text AS table_name, i.relname::text AS name,
           pg_get_indexdef(x.indexrelid) || CASE WHEN x.indisvalid THEN '' ELSE ' [INVALID]' END
             AS definition,
           (x.indpred IS NOT NULL OR x.indexprs IS NOT NULL OR NOT x.indisvalid) AS always
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
     WHERE t.relnamespace = 'public'::regnamespace
       AND NOT x.indisprimary
       AND t.relname <> '_prisma_migrations'
    UNION ALL
    SELECT CASE c.contype WHEN 'c' THEN 'check' WHEN 'x' THEN 'exclude' ELSE 'foreign_key' END,
           t.relname::text, c.conname::text, pg_get_constraintdef(c.oid),
           (c.contype <> 'f' OR NOT c.convalidated)
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relnamespace = 'public'::regnamespace AND c.contype IN ('c', 'x', 'f')
    UNION ALL
    SELECT 'trigger', t.relname::text, g.tgname::text,
           pg_get_triggerdef(g.oid) || CASE g.tgenabled WHEN 'O' THEN '' ELSE ' [DISABLED]' END,
           true
      FROM pg_trigger g
      JOIN pg_class t ON t.oid = g.tgrelid
     WHERE t.relnamespace = 'public'::regnamespace AND NOT g.tgisinternal
    UNION ALL
    SELECT 'function', '', p.oid::regprocedure::text, 'md5:' || md5(pg_get_functiondef(p.oid)), true
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT 'generated_column', t.relname::text, a.attname::text,
           format_type(a.atttypid, a.atttypmod) || ' GENERATED ' || pg_get_expr(d.adbin, d.adrelid),
           true
      FROM pg_attribute a
      JOIN pg_class t ON t.oid = a.attrelid
      JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE t.relnamespace = 'public'::regnamespace AND a.attgenerated <> '' AND NOT a.attisdropped
    UNION ALL
    SELECT 'rls', t.relname::text, '',
           'enabled' || CASE WHEN t.relforcerowsecurity THEN ' forced' ELSE '' END, true
      FROM pg_class t
     WHERE t.relnamespace = 'public'::regnamespace AND t.relrowsecurity
    UNION ALL
    SELECT 'policy', p.tablename::text, p.policyname::text,
           p.permissive || ' ' || p.cmd || ' TO ' || array_to_string(p.roles, ',')
             || ' USING ' || coalesce(p.qual, '-') || ' CHECK ' || coalesce(p.with_check, '-'),
           true
      FROM pg_policies p
     WHERE p.schemaname = 'public'
  `;

  const declared = prismaDeclaredNames();
  return rows
    .filter((row) => {
      if (row.always) return true;
      const names = row.kind === 'index' ? declared.indexes : declared.foreignKeys;
      return !names.has(row.name);
    })
    .map((row) =>
      [row.kind, row.table_name, row.name, row.definition.replace(/\s+/g, ' ').trim()].join(' | '),
    )
    .sort();
}

describe('objetos que solo existen en SQL', () => {
  it('coinciden con el inventario versionado', async () => {
    const actual = await readCatalog();

    if (process.env.UPDATE_SQL_INVENTORY === '1') {
      writeFileSync(INVENTORY_PATH, `${actual.join('\n')}\n`);
    }

    const expected = readFileSync(INVENTORY_PATH, 'utf8').split('\n').filter(Boolean);
    const actualSet = new Set(actual);
    const expectedSet = new Set(expected);

    expect({
      // En el inventario pero no en la base: borrado o cambiado por una migración.
      faltanEnLaBase: expected.filter((line) => !actualSet.has(line)),
      // En la base pero sin anotar: regenera el inventario (ver la cabecera).
      sinAnotar: actual.filter((line) => !expectedSet.has(line)),
    }).toEqual({ faltanEnLaBase: [], sinAnotar: [] });
  });
});
