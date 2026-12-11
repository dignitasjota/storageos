/**
 * Rescate de una cuenta del panel de administración. SOLO se ejecuta en el
 * servidor (no hay ninguna ruta HTTP que haga esto):
 *
 *   docker exec <api> node dist/scripts/rescue-superadmin.js --list
 *   docker exec <api> node dist/scripts/rescue-superadmin.js --email ana@ejemplo.com \
 *     [--reactivate] [--make-superadmin] [--reset-2fa] [--reset-password]
 *     [--set-owner] [--remove-owner]
 *
 *   --reactivate       Activa la cuenta (también una invitación sin aceptar).
 *   --make-superadmin  Le devuelve el rol superadmin.
 *   --reset-2fa        Quita la verificación en dos pasos y sus códigos.
 *   --reset-password   Escribe en pantalla un enlace de un solo uso (1 hora)
 *                      para elegir una contraseña nueva.
 *   --set-owner        La hace cuenta propietaria (la anterior deja de serlo).
 *                      Tiene que quedar como superadmin activo.
 *   --remove-owner     Le quita la protección de cuenta propietaria.
 *
 * La cuenta propietaria no se puede tocar desde el panel por otra persona; este
 * comando sí puede con ella.
 *
 * Cualquier acción cierra las sesiones de la cuenta, queda en el registro de
 * acciones y avisa en el panel.
 */
import { randomBytes } from 'node:crypto';

import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';

const LINK_TTL_MS = 60 * 60 * 1000;

export interface RescueOptions {
  email: string;
  reactivate?: boolean;
  makeSuperadmin?: boolean;
  resetTwoFactor?: boolean;
  resetPassword?: boolean;
  setOwner?: boolean;
  removeOwner?: boolean;
  /** Dirección de la web, para el enlace de contraseña. */
  webBaseUrl: string;
}

export interface RescueResult {
  done: string[];
  passwordLink: string | null;
  warnings: string[];
}

export async function rescueSuperAdmin(
  prisma: PrismaClient,
  options: RescueOptions,
): Promise<RescueResult> {
  const email = options.email.trim().toLowerCase();
  const account = await prisma.superAdmin.findUnique({ where: { email } });
  if (!account) throw new Error(`No hay ninguna cuenta del panel con el email ${email}`);
  const { reactivate, makeSuperadmin, resetTwoFactor, resetPassword, setOwner, removeOwner } =
    options;
  if (
    !reactivate &&
    !makeSuperadmin &&
    !resetTwoFactor &&
    !resetPassword &&
    !setOwner &&
    !removeOwner
  ) {
    throw new Error(
      'Indica qué hacer: --reactivate, --make-superadmin, --reset-2fa, --reset-password, --set-owner o --remove-owner',
    );
  }
  if (setOwner && removeOwner) throw new Error('--set-owner y --remove-owner se contradicen');
  if (makeSuperadmin && account.role === 'sales') {
    throw new Error('Es una cuenta de comercial: no se convierte en superadmin');
  }
  if (
    setOwner &&
    !((reactivate || account.isActive) && (makeSuperadmin || account.role === 'superadmin'))
  ) {
    throw new Error(
      'La cuenta propietaria tiene que ser un superadmin activo: añade --reactivate o --make-superadmin',
    );
  }

  const done: string[] = [];
  const warnings: string[] = [];
  const now = new Date();
  const secret = resetPassword ? randomBytes(32).toString('base64url') : null;

  if (reactivate) done.push('Cuenta activada');
  if (makeSuperadmin) done.push('Rol superadmin');
  if (resetTwoFactor) done.push('Verificación en dos pasos quitada');
  if (resetPassword) done.push('Enlace de contraseña nueva');
  if (setOwner) done.push('Cuenta propietaria');
  if (removeOwner) done.push('Ya no es la cuenta propietaria');

  await prisma.$transaction(async (tx) => {
    if (resetTwoFactor) {
      await tx.superAdminRecoveryCode.deleteMany({ where: { superAdminId: account.id } });
    }
    if (setOwner) {
      await tx.superAdmin.updateMany({ where: { isOwner: true }, data: { isOwner: false } });
    }
    await tx.superAdmin.update({
      where: { id: account.id },
      data: {
        tokensValidAfter: now,
        // Un cambio de email pedido antes del rescate no sigue en pie.
        pendingEmail: null,
        emailChangeTokenHash: null,
        emailChangeExpiresAt: null,
        ...(setOwner ? { isOwner: true } : {}),
        ...(removeOwner ? { isOwner: false } : {}),
        ...(reactivate ? { isActive: true, invitedAt: null } : {}),
        ...(makeSuperadmin ? { role: 'superadmin' } : {}),
        ...(resetTwoFactor
          ? {
              twoFactorEnabled: false,
              twoFactorSecretEncrypted: null,
              twoFactorPendingSecretEncrypted: null,
              twoFactorEnrolledAt: null,
              twoFactorLastStep: null,
              twoFactorFailedCount: 0,
              twoFactorFailedSince: null,
            }
          : {}),
        ...(secret
          ? {
              passwordResetTokenHash: await argonHash(secret),
              passwordResetExpiresAt: new Date(now.getTime() + LINK_TTL_MS),
            }
          : {}),
      },
    });
    await tx.superAdminSession.updateMany({
      where: { superAdminId: account.id, revokedAt: null },
      data: { revokedAt: now, revokedReason: 'logout_all' },
    });
    await tx.impersonationLog.updateMany({
      where: { superAdminId: account.id, revokedAt: null, expiresAt: { gt: now } },
      data: { revokedAt: now },
    });
    await tx.superAdminAuditLog.create({
      data: {
        action: 'admin.super_admin.rescued',
        targetType: 'super_admin',
        targetId: account.id,
        changes: { email, actions: done, via: 'server' },
      },
    });
    await tx.superAdminNotification.create({
      data: {
        type: 'team.delicate_action',
        title: `Cuenta rescatada desde el servidor: ${email}`.slice(0, 200),
        body: done.join('. '),
        link: '/admin/super-admins',
      },
    });
  });

  const active = reactivate || account.isActive;
  // Una invitación sin aceptar también vale con su enlace: al usarlo se activa.
  if (!active && !(resetPassword && account.invitedAt)) {
    warnings.push('La cuenta sigue desactivada: añade --reactivate');
  }
  if (account.invitedAt && reactivate && !resetPassword) {
    warnings.push('Nunca eligió contraseña: añade --reset-password');
  }
  return {
    done,
    warnings,
    passwordLink: secret
      ? `${options.webBaseUrl.replace(/\/+$/, '')}/admin/reset-password/${account.id}.${secret}`
      : null,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flag = (name: string) => argv.includes(name);
  const emailAt = argv.indexOf('--email');
  const email = emailAt >= 0 ? argv[emailAt + 1] : undefined;
  const url = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL;
  const prisma = url ? new PrismaClient({ datasources: { db: { url } } }) : new PrismaClient();
  try {
    if (flag('--list')) {
      const rows = await prisma.superAdmin.findMany({ orderBy: { createdAt: 'asc' } });
      for (const r of rows) {
        const state = r.isActive
          ? 'activa'
          : r.invitedAt
            ? 'invitación sin aceptar'
            : 'desactivada';
        console.info(
          `${r.email}  ${r.role}  ${state}${r.twoFactorEnabled ? '  con 2FA' : ''}${r.isOwner ? '  PROPIETARIA' : ''}`,
        );
      }
      return;
    }
    if (!email) {
      console.error(
        'Uso: node dist/scripts/rescue-superadmin.js --list | --email <email> [--reactivate] [--make-superadmin] [--reset-2fa] [--reset-password] [--set-owner] [--remove-owner]',
      );
      process.exitCode = 1;
      return;
    }
    const result = await rescueSuperAdmin(prisma, {
      email,
      reactivate: flag('--reactivate'),
      makeSuperadmin: flag('--make-superadmin'),
      resetTwoFactor: flag('--reset-2fa'),
      resetPassword: flag('--reset-password'),
      setOwner: flag('--set-owner'),
      removeOwner: flag('--remove-owner'),
      webBaseUrl: process.env.WEB_BASE_URL ?? 'http://localhost:3000',
    });
    for (const line of result.done) console.info(`[rescate] ${line}`);
    if (result.passwordLink) {
      console.info(`[rescate] Abre este enlace antes de 1 hora:\n${result.passwordLink}`);
    }
    for (const line of result.warnings) console.warn(`[rescate] Aviso: ${line}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(`[rescate] ${(err as Error).message}`);
    process.exit(1);
  });
}
