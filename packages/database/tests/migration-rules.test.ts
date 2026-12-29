import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BASELINE,
  checkName,
  checkSql,
  KNOWN_DUPLICATE_TIMESTAMPS,
  LARGE_TABLES,
} from './migration-rules';

const ROOT = resolve(__dirname, '../prisma');
const names = readdirSync(resolve(ROOT, 'migrations'))
  .filter((name) => statSync(resolve(ROOT, 'migrations', name)).isDirectory())
  .sort();
const sqlOf = (name: string) =>
  readFileSync(resolve(ROOT, 'migrations', name, 'migration.sql'), 'utf8');

/** Las migraciones de `main`, si la CI dice cuál es (MIGRATIONS_BASE_REF). */
function migrationsOfBase(ref: string): string[] {
  return execFileSync('git', ['ls-tree', '--name-only', ref, 'migrations/'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .map((line) => line.replace(/^migrations\//, ''))
    .filter((name) => /^\d{14}_/.test(name))
    .sort();
}

describe('reglas de las migraciones (docs/MIGRACIONES.md)', () => {
  const recent = names.filter((name) => name > BASELINE);

  it('el nombre ordena después de lo que ya está aplicado', () => {
    expect(recent.flatMap((name) => checkName(name, BASELINE))).toEqual([]);
  });

  it('cada migración nueva va después de la última de main', () => {
    const ref = process.env.MIGRATIONS_BASE_REF;
    if (!ref) return;
    const base = migrationsOfBase(ref);
    expect(base.length).toBeGreaterThan(0);
    const latest = base.at(-1)!;
    const added = names.filter((name) => !base.includes(name));
    expect(added.flatMap((name) => checkName(name, latest))).toEqual([]);
  });

  it('no hay dos con la misma marca', () => {
    const stamps = names.map((name) => name.slice(0, 14));
    const repeated = stamps.filter((stamp, i) => stamps.indexOf(stamp) !== i);
    expect(repeated).toEqual(KNOWN_DUPLICATE_TIMESTAMPS);
  });

  it('las nuevas no bloquean tablas con datos', () => {
    expect(recent.flatMap((name) => checkSql(name, sqlOf(name)))).toEqual([]);
  });

  it('las tablas grandes de la lista existen', () => {
    const schema = readFileSync(resolve(ROOT, 'schema.prisma'), 'utf8');
    expect(LARGE_TABLES.filter((table) => !schema.includes(`@@map("${table}")`))).toEqual([]);
  });

  it('la plantilla cumple las reglas', () => {
    const template = readFileSync(resolve(ROOT, 'migration-template.sql'), 'utf8');
    expect(checkSql('plantilla', template)).toEqual([]);
  });

  describe('detecta', () => {
    const problems = (sql: string) => checkSql('x', sql).join(' | ');
    const timeout = "SET lock_timeout = '5s';\n";

    it('un índice sin CONCURRENTLY sobre una tabla grande', () => {
      expect(problems(`${timeout}CREATE INDEX i ON "invoices" (tenant_id);`)).toContain(
        'sin CONCURRENTLY',
      );
      expect(problems('CREATE INDEX CONCURRENTLY "i" ON "invoices" ("tenant_id");')).toBe('');
      expect(problems('SELECT 1; CREATE INDEX CONCURRENTLY i ON invoices (id);')).toContain(
        'va solo',
      );
    });

    it('claves ajenas y CHECK sin NOT VALID, y rellenos en la migración', () => {
      expect(
        problems(`${timeout}ALTER TABLE payments ADD CONSTRAINT c CHECK (amount >= 0);`),
      ).toContain('NOT VALID');
      expect(
        problems(`${timeout}ALTER TABLE payments ADD CONSTRAINT c CHECK (amount >= 0) NOT VALID;`),
      ).toBe('');
      expect(
        problems(
          `${timeout}ALTER TABLE payments ADD CONSTRAINT c CHECK (amount >= 0) NOT VALID; ALTER TABLE payments VALIDATE CONSTRAINT c;`,
        ),
      ).toContain('otra migración');
      expect(problems(`${timeout}UPDATE contracts SET price_monthly = 0;`)).toContain('por lotes');
    });

    it('tocar una tabla existente sin lock_timeout; una tabla nueva no lo necesita', () => {
      expect(problems('ALTER TABLE tenants ADD COLUMN x TEXT;')).toContain('lock_timeout');
      expect(problems('CREATE TABLE t (id int); CREATE INDEX i ON t (id);')).toBe('');
    });

    it('la excepción exige un motivo escrito', () => {
      const sql = 'UPDATE invoices SET notes = NULL;';
      expect(problems(`-- migracion-segura:\n${sql}`)).not.toBe('');
      expect(problems(`-- migracion-segura: solo hay cien filas afectadas\n${sql}`)).toBe('');
    });

    it('un nombre con la fecha de hoy, anterior a lo ya aplicado', () => {
      expect(checkName('20261229100000_algo', BASELINE)).not.toEqual([]);
    });
  });
});
