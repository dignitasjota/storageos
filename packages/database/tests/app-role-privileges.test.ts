import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { createPrismaClient } from '../src/prisma-client';

/**
 * Las copias no guardan los privilegios del rol de la aplicación: al restaurar,
 * `restore-db` (deploy/backup) los reaplica con `scripts/app-role-privileges.sql`. Esta
 * prueba obliga a que ese fichero diga lo mismo que las migraciones.
 *
 * Si falla tras una migración con `REVOKE … FROM storageos_app`, añade la tabla
 * (o función) a la lista del fichero SQL.
 */

const SQL_PATH = resolve(__dirname, '../../../scripts/app-role-privileges.sql');
const sql = readFileSync(SQL_PATH, 'utf8');

const admin = createPrismaClient();

afterAll(async () => {
  await admin.$disconnect();
});

function listedNames(variable: string): string[] {
  const block = new RegExp(`${variable} text\\[\\] := ARRAY\\[([\\s\\S]*?)\\];`).exec(sql);
  if (!block) throw new Error(`No se encuentra la lista ${variable} en ${SQL_PATH}`);
  return [...block[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

type Client = Pick<typeof admin, '$queryRaw'>;

/** Tablas sobre las que el rol de la aplicación no tiene el juego completo. */
async function restrictedTables(db: Client): Promise<{ name: string; privileges: string }[]> {
  return db.$queryRaw`
    SELECT name, privileges FROM (
      SELECT c.relname::text AS name,
             concat_ws(',',
               CASE WHEN has_table_privilege('storageos_app', c.oid, 'SELECT') THEN 'SELECT' END,
               CASE WHEN has_table_privilege('storageos_app', c.oid, 'INSERT') THEN 'INSERT' END,
               CASE WHEN has_table_privilege('storageos_app', c.oid, 'UPDATE') THEN 'UPDATE' END,
               CASE WHEN has_table_privilege('storageos_app', c.oid, 'DELETE') THEN 'DELETE' END,
               CASE WHEN has_table_privilege('storageos_app', c.oid, 'TRUNCATE') THEN 'TRUNCATE' END
             ) AS privileges
        FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
    ) t
    WHERE privileges <> 'SELECT,INSERT,UPDATE,DELETE'
    ORDER BY name
  `;
}

async function restrictedFunctions(db: Client): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT p.oid::regprocedure::text AS name
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND NOT has_function_privilege('storageos_app', p.oid, 'EXECUTE')
     ORDER BY 1
  `;
  return rows.map((row) => row.name);
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);

const expectedTables = () =>
  [
    ...listedNames('revoked_tables').map((name) => ({ name, privileges: '' })),
    ...listedNames('read_only_tables').map((name) => ({ name, privileges: 'SELECT' })),
  ].sort(byName);
const expectedFunctions = () => listedNames('revoked_functions').sort();

describe('privilegios del rol de la aplicación', () => {
  it('las tablas y funciones retiradas son las de scripts/app-role-privileges.sql', async () => {
    expect((await restrictedTables(admin)).sort(byName)).toEqual(expectedTables());
    expect((await restrictedFunctions(admin)).sort()).toEqual(expectedFunctions());
  });

  it('el guion los recupera después de una restauración que lo concede todo', async () => {
    const rollback = new Error('rollback');

    await expect(
      admin.$transaction(
        async (tx) => {
          // Lo que deja `pg_restore` por los privilegios por defecto.
          await tx.$executeRawUnsafe(
            'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO storageos_app',
          );
          await tx.$executeRawUnsafe(
            'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO storageos_app',
          );
          expect(await restrictedTables(tx)).toEqual([]);

          await tx.$executeRawUnsafe(sql);

          expect((await restrictedTables(tx)).sort(byName)).toEqual(expectedTables());
          expect((await restrictedFunctions(tx)).sort()).toEqual(expectedFunctions());
          throw rollback;
        },
        { timeout: 60_000, maxWait: 30_000 },
      ),
    ).rejects.toBe(rollback);
  });
});
