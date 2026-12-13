import { hash as argonHash } from '@node-rs/argon2';

import type { PrismaClient } from '@storageos/database';

/** El login no admite contraseñas fuera de estos límites. */
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

/**
 * Crea la cuenta inicial si no existe. Si ya existe no se toca nada: ni la
 * contraseña (puede haberla cambiado), ni el rol, ni si está activa.
 */
export async function ensureBootstrapSuperAdmin(
  prisma: PrismaClient,
  input: { email: string; password: string; fullName: string },
): Promise<'created' | 'exists' | 'invalid_password'> {
  if (await prisma.superAdmin.findUnique({ where: { email: input.email } })) {
    console.info(`[bootstrap] super admin ya existe: ${input.email} (no se toca)`);
    return 'exists';
  }
  if (input.password.length < MIN_PASSWORD || input.password.length > MAX_PASSWORD) {
    console.error(
      `[bootstrap] super admin NO creado: BOOTSTRAP_SUPERADMIN_PASSWORD debe tener de ${MIN_PASSWORD} a ${MAX_PASSWORD} caracteres (recomendado, 12 o más); con otra no se podría entrar`,
    );
    return 'invalid_password';
  }
  // En una instalación nueva, esta es la cuenta propietaria.
  const isOwner = (await prisma.superAdmin.count()) === 0;
  // @node-rs/argon2 usa Argon2id por defecto (igual que AuthService).
  const created = await prisma.superAdmin.create({
    data: {
      email: input.email,
      passwordHash: await argonHash(input.password),
      fullName: input.fullName,
      role: 'superadmin',
      isOwner,
    },
  });
  await prisma.superAdminAuditLog.create({
    data: {
      action: 'admin.super_admin.created',
      targetType: 'super_admin',
      targetId: created.id,
      changes: { email: created.email, role: created.role, via: 'bootstrap' },
    },
  });
  await prisma.superAdminNotification.create({
    data: {
      type: 'team.delicate_action',
      title: 'Cuenta superadmin creada al desplegar',
      body: `${created.email}, por las variables BOOTSTRAP_SUPERADMIN_*.`,
      link: '/admin/super-admins',
    },
  });
  console.info(`[bootstrap] super admin creado: ${created.email}`);
  return 'created';
}
