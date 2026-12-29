import type { PrismaClient } from '@storageos/database';

export const GRAFANA_DB_ROLE = 'storageos_grafana';

/**
 * Rol con el que Grafana lee Postgres: solo las dos tablas de seguridad de sus
 * paneles. Se crea (o se le pone la contraseña nueva) desde `bootstrap` si el
 * stack define `GRAFANA_DB_PASSWORD`. Necesita la conexión de administración.
 */
export async function ensureGrafanaRole(prisma: PrismaClient, password: string): Promise<void> {
  const exists = await prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM pg_roles WHERE rolname = 'storageos_grafana'`;
  // `CREATE ROLE` no admite parámetros: la sentencia la compone Postgres con `%L`.
  const template = `${exists.length > 0 ? 'ALTER' : 'CREATE'} ROLE ${GRAFANA_DB_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L`;
  const [row] = await prisma.$queryRaw<Array<{ sql: string }>>`
    SELECT format(${template}, ${password}::text) AS sql`;
  await prisma.$executeRawUnsafe(row!.sql);
  for (const statement of [
    `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${GRAFANA_DB_ROLE}`,
    `GRANT USAGE ON SCHEMA public TO ${GRAFANA_DB_ROLE}`,
    `GRANT SELECT ON public.security_events, public.super_admin_audit_logs TO ${GRAFANA_DB_ROLE}`,
  ]) {
    await prisma.$executeRawUnsafe(statement);
  }
}
