/**
 * Usuarios y secretos de prueba de staging. Lo lanza cada despliegue de
 * `docker-compose.staging.yml`, después de anonimizar; se puede repetir.
 *
 *  - Un super admin y, en cada negocio, propietario, gestor, empleado y solo lectura.
 *  - En cada negocio, un inquilino con contrato en vigor que entra en el área de clientes.
 *  - Un PIN nuevo para cada acceso y un IBAN de ejemplo para cada mandato, cifrados con
 *    la clave de staging (los de producción no se pueden leer aquí, ni hace falta).
 *  - Los textos de serie de las plantillas de correo.
 *
 * Se niega a hacer nada si no es staging o la base no está anonimizada.
 */
import { randomInt } from 'node:crypto';

import { hash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';

import { CryptoService } from '../common/crypto/crypto.service';
import { ENCRYPTED_COLUMNS } from '../common/crypto/encrypted-columns';
import { isStaging, stagingProblems } from '../common/staging/staging';
import { BUILTIN_TEMPLATES } from '../modules/communications/builtin-templates';

/** IBAN de ejemplo del Banco de España: válido y de nadie. */
const TEST_IBAN = 'ES9121000418450200051332';

export const STAGING_USERS = [
  { email: 'propietario@example.invalid', role: 'owner', fullName: 'Propietario de prueba' },
  { email: 'gestor@example.invalid', role: 'manager', fullName: 'Gestor de prueba' },
  { email: 'empleado@example.invalid', role: 'staff', fullName: 'Empleado de prueba' },
  { email: 'lectura@example.invalid', role: 'readonly', fullName: 'Solo lectura de prueba' },
] as const;
export const STAGING_CUSTOMER_EMAIL = 'cliente@example.invalid';

function required(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (value.length < 12) throw new Error(`${name} tiene que tener 12 caracteres o más`);
  return value;
}

export async function seedStaging(db: PrismaClient, crypto: CryptoService): Promise<void> {
  const [marker] = await db.$queryRaw<{ ok: boolean }[]>`
    SELECT to_regclass('staging.environment') IS NOT NULL AS ok`;
  const [state] = marker?.ok
    ? await db.$queryRaw<{ ready: boolean }[]>`
        SELECT anonymized_at IS NOT NULL
           AND system_identifier = (SELECT system_identifier FROM pg_control_system()) AS ready
          FROM staging.environment`
    : [];
  if (!state?.ready) throw new Error('la base no es la de staging o no está anonimizada');

  const adminEmail = (
    process.env.STAGING_ADMIN_EMAIL?.trim() || 'admin@example.invalid'
  ).toLowerCase();
  const admin = {
    passwordHash: await hash(required('STAGING_ADMIN_PASSWORD')),
    fullName: 'Super admin de staging',
    role: 'superadmin' as const,
    isActive: true,
    isOwner: true,
  };
  await db.superAdmin.updateMany({
    where: { email: { not: adminEmail }, isOwner: true },
    data: { isOwner: false },
  });
  await db.superAdmin.upsert({
    where: { email: adminEmail },
    create: { email: adminEmail, ...admin },
    update: admin,
  });

  const passwordHash = await hash(required('STAGING_USER_PASSWORD'));
  const verified = new Date();
  const tenants = await db.tenant.findMany({
    where: { deletedAt: null },
    select: { id: true, slug: true },
    orderBy: { createdAt: 'asc' },
  });
  for (const tenant of tenants) {
    for (const user of STAGING_USERS) {
      await db.user.upsert({
        where: { tenantId_email: { tenantId: tenant.id, email: user.email } },
        create: { tenantId: tenant.id, ...user, passwordHash, emailVerifiedAt: verified },
        update: { passwordHash, isActive: true, role: user.role, tenantRoleId: null },
      });
    }
    const already = await db.customer.findFirst({
      where: { tenantId: tenant.id, email: STAGING_CUSTOMER_EMAIL, deletedAt: null },
      select: { id: true },
    });
    const customer =
      already ??
      (await db.customer.findFirst({
        where: {
          tenantId: tenant.id,
          deletedAt: null,
          contracts: { some: { status: { in: ['active', 'ending'] }, deletedAt: null } },
        },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      }));
    if (customer) {
      await db.customer.update({
        where: { id: customer.id },
        data: {
          email: STAGING_CUSTOMER_EMAIL,
          portalAccessEnabled: true,
          portalPasswordHash: passwordHash,
        },
      });
    }
  }

  // Un PIN de prueba por acceso (solo a los que no tienen: repetirlo no los cambia).
  const pins = await db.accessCredential.findMany({
    where: { secretEncrypted: null, method: { in: ['pin', 'qr'] } },
    select: { id: true, tenantId: true },
  });
  for (const c of pins) {
    const pin = String(randomInt(100_000, 1_000_000));
    await db.accessCredential.update({
      where: { id: c.id },
      data: {
        secretHash: await hash(pin),
        secretPreview: pin.slice(-2),
        secretEncrypted: crypto.encryptString(pin, c.tenantId),
      },
    });
  }

  // Mandatos: la columna es obligatoria y ha quedado «pendiente».
  for (const column of ENCRYPTED_COLUMNS.filter((c) => /sepa_mandates$/.test(c.table))) {
    const rows = await db.$queryRawUnsafe<{ id: string; tenant_id: string }[]>(
      `SELECT id::text, tenant_id::text FROM "${column.table}" WHERE "${column.column}" = 'pendiente'`,
    );
    for (const row of rows) {
      await db.$executeRawUnsafe(
        `UPDATE "${column.table}" SET "${column.column}" = $1 WHERE id = $2::uuid`,
        crypto.encryptString(TEST_IBAN, column.aad(row)),
        row.id,
      );
    }
  }

  for (const t of BUILTIN_TEMPLATES) {
    await db.messageTemplate.updateMany({
      where: { code: t.code, bodyText: { startsWith: 'anon-' } },
      data: { name: t.name, subject: t.subject, bodyText: t.bodyText, bodyHtml: t.bodyHtml },
    });
  }

  console.info(
    `[staging] ${tenants.length} negocios con usuarios de prueba y ${pins.length} PIN nuevos. Identificadores: ${tenants.map((t) => t.slug).join(', ')}`,
  );
}

async function main(): Promise<void> {
  if (!isStaging()) throw new Error('APP_ENV no es staging');
  const problems = stagingProblems();
  if (problems.length > 0) throw new Error(problems.join('; '));
  const db = new PrismaClient({
    datasources: { db: { url: process.env.DATABASE_ADMIN_URL ?? '' } },
  });
  const crypto = new CryptoService({
    get: (key: string) => process.env[key],
  } as unknown as ConstructorParameters<typeof CryptoService>[0]);
  try {
    await seedStaging(db, crypto);
  } finally {
    await db.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(`[staging] ERROR: ${(err as Error).message}`);
    process.exit(1);
  });
}
