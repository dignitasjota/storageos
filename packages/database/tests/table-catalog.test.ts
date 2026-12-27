import { afterAll, describe, expect, it } from 'vitest';

import { createPrismaClient } from '../src/prisma-client';

/**
 * Los privilegios por defecto dan al rol de la aplicación leer y escribir en
 * toda tabla nueva. Si una migración olvida la RLS o el `REVOKE`, queda abierta
 * a todos los tenants sin que nada lo avise: lo avisa esta prueba.
 *
 * Si falla con una tabla nueva: con `tenant_id`, `ENABLE ROW LEVEL SECURITY` y
 * su política; global, `REVOKE ALL … FROM storageos_app` (y apúntala en
 * `scripts/app-role-privileges.sql`). Solo si la aplicación de verdad la
 * necesita sin `tenant_id`, añádela a la lista de abajo explicando por qué.
 */

/** Tablas sin `tenant_id` a las que el rol de la aplicación puede llegar. */
const WITHOUT_TENANT_ID: Record<string, { privileges: string; rls: boolean }> = {
  // Se aíslan con RLS a través de su tabla madre.
  facility_floors: { privileges: 'SELECT,INSERT,UPDATE,DELETE', rls: true },
  support_ticket_messages: { privileges: 'SELECT,INSERT,UPDATE,DELETE', rls: true },
  tenants: { privileges: 'SELECT,INSERT,UPDATE,DELETE', rls: true },
  // Catálogo común: solo lectura.
  subscription_addons: { privileges: 'SELECT', rls: false },
  subscription_plans: { privileges: 'SELECT', rls: false },
};

const admin = createPrismaClient();

afterAll(async () => {
  await admin.$disconnect();
});

interface TableRow {
  name: string;
  has_tenant_id: boolean;
  rls: boolean;
  privileges: string;
}

function tables(): Promise<TableRow[]> {
  return admin.$queryRaw<TableRow[]>`
    SELECT c.relname::text AS name,
           EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
           ) AS has_tenant_id,
           (c.relrowsecurity
             AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)) AS rls,
           concat_ws(',',
             CASE WHEN has_table_privilege('storageos_app', c.oid, 'SELECT') THEN 'SELECT' END,
             CASE WHEN has_table_privilege('storageos_app', c.oid, 'INSERT') THEN 'INSERT' END,
             CASE WHEN has_table_privilege('storageos_app', c.oid, 'UPDATE') THEN 'UPDATE' END,
             CASE WHEN has_table_privilege('storageos_app', c.oid, 'DELETE') THEN 'DELETE' END,
             CASE WHEN has_table_privilege('storageos_app', c.oid, 'TRUNCATE') THEN 'TRUNCATE' END
           ) AS privileges
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
     ORDER BY 1
  `;
}

describe('catálogo de tablas', () => {
  it('ninguna tabla con tenant_id está al alcance del rol sin RLS y política', async () => {
    const open = (await tables()).filter((t) => t.has_tenant_id && t.privileges && !t.rls);
    expect(open.map((t) => t.name)).toEqual([]);
  });

  it('las tablas sin tenant_id al alcance del rol son solo las de la lista', async () => {
    const reachable = (await tables()).filter((t) => !t.has_tenant_id && t.privileges);
    expect(
      Object.fromEntries(reachable.map((t) => [t.name, { privileges: t.privileges, rls: t.rls }])),
    ).toEqual(WITHOUT_TENANT_ID);
  });
});
