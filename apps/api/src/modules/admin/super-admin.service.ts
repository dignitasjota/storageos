import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { Prisma, type SuperAdmin } from '@storageos/database';
import { renderAdminEmail, SUPER_ADMIN_ROLE_LABELS } from '@storageos/shared';

import { verifyAgainstDummyHash } from '../../common/security/dummy-password';
import { respondThenRun } from '../../common/security/respond-then-run';
import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import {
  ACCOUNT_LOCK_MINUTES,
  ACCOUNT_MAX_ATTEMPTS,
  AccountThrottleService,
  type AccountRef,
} from '../security-events/account-throttle.service';
import { SecurityBlocksService } from '../security-events/security-blocks.service';
import { SecurityEventsService } from '../security-events/security-events.service';

import { SuperAdminAuditService } from './super-admin-audit.service';
import { SuperAdminSessionsService } from './super-admin-sessions.service';
import { SuperAdminTwoFactorService } from './super-admin-two-factor.service';

import type { AuthenticatedSuperAdmin } from './current-super-admin.decorator';
import type { Env } from '../../config/env.schema';
import type {
  SuperAdminDto,
  SuperAdminEmailResultDto,
  SuperAdminLoginInput,
  SuperAdminLoginRequires2faResponse,
  SuperAdminRoleValue,
  SuperAdminSessionDto,
} from '@storageos/shared';

/** El enlace de recuperar la contraseña caduca pronto; el de la invitación, a los días. */
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Plazo para confirmar un email nuevo desde esa dirección. */
const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;

const NO_EMAIL_CHANGE = {
  pendingEmail: null,
  emailChangeTokenHash: null,
  emailChangeExpiresAt: null,
} as const;

/** Invitación sin aceptar: la cuenta aún no está activa. */
export function invitationState(
  record: Pick<SuperAdmin, 'isActive' | 'invitedAt' | 'passwordResetExpiresAt'>,
  now = new Date(),
): 'pending' | 'expired' | null {
  if (record.isActive || !record.invitedAt) return null;
  const expires = record.passwordResetExpiresAt;
  return expires && expires.getTime() > now.getTime() ? 'pending' : 'expired';
}

interface CreateSuperAdminInput {
  email: string;
  /** Sin contraseña queda como invitación: no está activa hasta que elija la suya. */
  password?: string | undefined;
  fullName: string;
  role?: SuperAdminRoleValue;
}

export interface SuperAdminLoginMeta {
  ipAddress?: string | undefined;
  userAgent?: string | undefined;
}

/** Resultado del login con cookie httpOnly de refresh. */
export interface SuperAdminLoginSuccessResult {
  body: SuperAdminSessionDto;
  refreshToken: string;
  refreshTtlSeconds: number;
}

/** Login que requiere completar 2FA: NO se emite refresh todavia. */
export interface SuperAdminLoginPendingResult {
  body: SuperAdminLoginRequires2faResponse;
}

export type SuperAdminLoginResult = SuperAdminLoginSuccessResult | SuperAdminLoginPendingResult;

/**
 * Gestion de super administradores: login, lookup y CRUD basico.
 *
 * Los super admins viven en la tabla global `super_admins` (sin tenantId).
 * Su autenticacion es completamente independiente de la de los tenant users
 * y se firma con `SUPER_ADMIN_JWT_SECRET` + purpose='superadmin'.
 *
 * No hay auto-registro: los crea el seed/CLI o un super admin desde el panel.
 */
@Injectable()
export class SuperAdminService {
  private readonly logger = new Logger(SuperAdminService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env, true>,
    private readonly sessions: SuperAdminSessionsService,
    private readonly twoFactor: SuperAdminTwoFactorService,
    private readonly audit: SuperAdminAuditService,
    private readonly securityEvents: SecurityEventsService,
    private readonly email: EmailService,
    private readonly blocks: SecurityBlocksService,
    private readonly accountThrottle: AccountThrottleService,
  ) {}

  // =============================== login ===================================

  /**
   * Login del super admin.
   *
   *   - Si el admin tiene `twoFactorEnabled=true`, devolvemos
   *     `{ requires2fa: true, pendingToken, expiresIn }` y NO emitimos
   *     sesion. El cliente debe llamar a `/admin/auth/2fa/challenge` con
   *     el `pendingToken` + un codigo TOTP o recovery code.
   *   - Si NO tiene 2FA, devolvemos `accessToken` + creamos un
   *     `SuperAdminSession` cuyo refresh token devolvemos al controller
   *     para que lo guarde en cookie httpOnly `super_admin_refresh`.
   */
  async login(
    input: SuperAdminLoginInput,
    meta: SuperAdminLoginMeta = {},
  ): Promise<SuperAdminLoginResult> {
    // El mismo cuerpo y el mismo coste que una contraseña mala.
    await this.blocks.assertAllowed({
      email: input.email,
      ...meta,
      password: input.password,
      error: new UnauthorizedException({
        code: 'invalid_credentials',
        message: 'Credenciales invalidas',
      }),
    });
    const account: AccountRef = { surface: 'admin', email: input.email, ...meta };
    const { locking } = await this.accountThrottle.attempt(account);
    const record = await this.admin.superAdmin.findUnique({ where: { email: input.email } });
    if (!record) {
      // No autenticado: superAdminId queda null pero registramos el intento
      // con el email para auditoria.
      await this.audit.record({
        action: 'admin.login.failed',
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
        changes: { email: input.email, reason: 'email_not_found' },
      });
      await this.recordFailedLogin(input.email, 'email_not_found', meta);
      await verifyAgainstDummyHash(input.password); // mismo coste que un login real
      throw new UnauthorizedException({
        code: 'invalid_credentials',
        message: 'Credenciales invalidas',
      });
    }
    const passwordOk = await argonVerify(record.passwordHash, input.password);
    if (!passwordOk) {
      await this.audit.record({
        superAdminId: record.id,
        action: 'admin.login.failed',
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
        changes: { email: input.email, reason: 'wrong_password' },
      });
      await this.recordFailedLogin(input.email, 'wrong_password', meta);
      if (locking && record.isActive) await this.noticeAccountLocked(account, record.email);
      throw new UnauthorizedException({
        code: 'invalid_credentials',
        message: 'Credenciales invalidas',
      });
    }
    await this.accountThrottle.clear(account);
    // El estado de la cuenta se comprueba DESPUÉS de la contraseña: si no,
    // un 403 `account_disabled` revelaba que el email existe sin conocer la clave.
    if (!record.isActive) {
      await this.audit.record({
        superAdminId: record.id,
        action: 'admin.login.failed',
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
        changes: { email: input.email, reason: 'account_disabled' },
      });
      await this.recordFailedLogin(input.email, 'account_disabled', meta);
      throw new ForbiddenException({
        code: 'account_disabled',
        message: 'Cuenta desactivada',
      });
    }

    if (record.twoFactorEnabled) {
      const { pendingToken, expiresIn } = await this.twoFactor.issuePendingToken(record.id);
      this.logger.log(`admin.login.requires_2fa adminId=${record.id} ip=${meta.ipAddress ?? '-'}`);
      await this.audit.record({
        superAdminId: record.id,
        action: 'admin.login.requires_2fa',
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent ?? null,
      });
      return {
        body: {
          requires2fa: true,
          pendingToken,
          expiresIn,
        },
      };
    }

    await this.admin.superAdmin.update({
      where: { id: record.id },
      data: { lastLoginAt: new Date() },
    });

    const expiresIn = this.config.get('SUPER_ADMIN_JWT_TTL_SECONDS', { infer: true });
    const accessToken = await this.jwt.signAsync(
      {
        email: record.email,
        role: record.role,
        purpose: 'superadmin',
        iatMs: Date.now(),
      } satisfies Omit<AuthenticatedSuperAdmin, 'sub' | 'iat' | 'exp'>,
      {
        subject: record.id,
        secret: this.config.get('SUPER_ADMIN_JWT_SECRET', { infer: true }),
        expiresIn,
      },
    );

    const { refreshToken } = await this.sessions.createSession({
      superAdminId: record.id,
      ...(meta.userAgent !== undefined ? { userAgent: meta.userAgent } : {}),
      ...(meta.ipAddress !== undefined ? { ipAddress: meta.ipAddress } : {}),
    });
    this.logger.log(`admin.login.success adminId=${record.id} ip=${meta.ipAddress ?? '-'}`);
    await this.audit.record({
      superAdminId: record.id,
      action: 'admin.login.success',
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return {
      body: {
        accessToken,
        expiresIn,
        admin: this.toDto(record),
      },
      refreshToken,
      refreshTtlSeconds: this.sessions.getRefreshTtlSeconds(),
    };
  }

  /**
   * Emite un nuevo access token tras rotar el refresh. El controller se
   * encarga de leer la cookie y reescribirla con el nuevo refresh.
   */
  async refreshAccessToken(
    refreshToken: string,
    meta: SuperAdminLoginMeta = {},
  ): Promise<{
    accessToken: string;
    expiresIn: number;
    refreshToken: string;
    refreshTtlSeconds: number;
  }> {
    const blocked = new UnauthorizedException({
      code: 'invalid_refresh',
      message: 'Refresh invalido',
    });
    await this.blocks.assertAllowed({ ...meta, error: blocked });
    const result = await this.sessions.rotateSession({
      refreshToken,
      ...(meta.userAgent !== undefined ? { userAgent: meta.userAgent } : {}),
      ...(meta.ipAddress !== undefined ? { ipAddress: meta.ipAddress } : {}),
    });
    const record = await this.admin.superAdmin.findUnique({
      where: { id: result.superAdminId },
    });
    if (!record || !record.isActive) {
      await this.sessions.revokeSession({
        sessionId: result.session.id,
        superAdminId: result.superAdminId,
        reason: 'logout',
      });
      throw new UnauthorizedException({
        code: 'account_disabled',
        message: 'Cuenta no disponible',
      });
    }
    const expiresIn = this.config.get('SUPER_ADMIN_JWT_TTL_SECONDS', { infer: true });
    const accessToken = await this.jwt.signAsync(
      {
        email: record.email,
        role: record.role,
        purpose: 'superadmin',
        iatMs: Date.now(),
      } satisfies Omit<AuthenticatedSuperAdmin, 'sub' | 'iat' | 'exp'>,
      {
        subject: record.id,
        secret: this.config.get('SUPER_ADMIN_JWT_SECRET', { infer: true }),
        expiresIn,
      },
    );
    this.logger.log(`admin.session.refreshed adminId=${record.id} ip=${meta.ipAddress ?? '-'}`);
    return {
      accessToken,
      expiresIn,
      refreshToken: result.refreshToken,
      refreshTtlSeconds: this.sessions.getRefreshTtlSeconds(),
    };
  }

  // ============================== lookup ===================================

  async getById(id: string): Promise<SuperAdminDto> {
    const record = await this.admin.superAdmin.findUnique({ where: { id } });
    if (!record) {
      throw new NotFoundException({
        code: 'super_admin_not_found',
        message: 'Super admin no encontrado',
      });
    }
    return this.toDto(record);
  }

  async list(): Promise<SuperAdminDto[]> {
    const [rows, sessions] = await Promise.all([
      this.admin.superAdmin.findMany({ orderBy: { createdAt: 'asc' } }),
      // Cada renovación crea una sesión: la más reciente es el último uso.
      this.admin.superAdminSession.groupBy({ by: ['superAdminId'], _max: { createdAt: true } }),
    ]);
    const renewed = new Map(sessions.map((s) => [s.superAdminId, s._max.createdAt]));
    return rows.map((r) => {
      const dates = [r.lastLoginAt, renewed.get(r.id)].filter((d): d is Date => !!d);
      const last = dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null;
      return { ...this.toDto(r), lastActiveAt: last?.toISOString() ?? null };
    });
  }

  // ============================== create ===================================

  /**
   * Crea un super admin. Sin contraseña es una invitación: la cuenta no está
   * activa hasta que la acepte. No envía nada: quien llama anota primero el alta
   * y después usa `sendAccessEmail`, para que un fallo del correo no la deje sin
   * rastro.
   */
  async create(input: CreateSuperAdminInput): Promise<SuperAdminDto> {
    const exists = emailTaken();
    if (await this.admin.superAdmin.findUnique({ where: { email: input.email } })) throw exists;
    const passwordHash = await argonHash(input.password ?? randomBytes(32).toString('base64url'));
    const now = new Date();
    let created: SuperAdmin;
    try {
      created = await this.admin.superAdmin.create({
        data: {
          email: input.email,
          passwordHash,
          fullName: input.fullName,
          role: input.role ?? 'support',
          ...(input.password
            ? {}
            : {
                isActive: false,
                invitedAt: now,
                passwordResetExpiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
              }),
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw exists;
      throw err;
    }
    this.logger.log(`Super admin creado: ${created.email} (${created.role})`);
    return this.toDto(created);
  }

  /**
   * El correo de una cuenta recién creada: la invitación, o el aviso de que ya
   * existe (si se le puso la contraseña a mano). Nunca lanza.
   */
  async sendAccessEmail(id: string): Promise<SuperAdminEmailResultDto> {
    const record = await this.findOrThrow(id);
    if (record.invitedAt) return this.sendInvitation(record);
    const url = `${this.config.get('WEB_BASE_URL', { infer: true })}/admin/login`;
    return this.deliver(record.email, 'Tu cuenta del panel de TrasterOS', [
      `Hola, ${record.fullName}:`,
      `Te han creado una cuenta en el panel de administración de TrasterOS (${SUPER_ADMIN_ROLE_LABELS[record.role]}).`,
      'Pide la contraseña a quien te la ha creado y cámbiala al entrar, en «Seguridad».',
      `[[boton: Entrar al panel | ${url}]]`,
    ]);
  }

  /** Enlace nuevo para una invitación sin aceptar; el anterior deja de valer. */
  async resendInvitation(id: string): Promise<SuperAdminEmailResultDto> {
    const record = await this.findOrThrow(id);
    if (record.isActive || !record.invitedAt) {
      throw new BadRequestException({
        code: 'invitation_not_pending',
        message: 'Esa cuenta no tiene una invitación pendiente',
      });
    }
    return this.sendInvitation(record);
  }

  // ============================ contraseña =================================

  /** Pide la actual y cierra todas las sesiones: hay que volver a entrar. */
  async changePassword(
    adminId: string,
    input: { currentPassword: string; newPassword: string },
    meta: SuperAdminLoginMeta = {},
  ): Promise<void> {
    const record = await this.admin.superAdmin.findUniqueOrThrow({ where: { id: adminId } });
    if (!(await argonVerify(record.passwordHash, input.currentPassword))) {
      throw new ForbiddenException({
        code: 'wrong_password',
        message: 'La contraseña actual no es correcta',
      });
    }
    await this.storePassword(adminId, input.newPassword);
    await this.audit.record({
      superAdminId: adminId,
      action: 'admin.password.changed',
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /** Nunca dice si el email existe: la respuesta es la misma en todos los casos. */
  async requestPasswordReset(email: string, meta: SuperAdminLoginMeta = {}): Promise<void> {
    if (await this.blocks.isBlocked({ email, ...meta })) return;
    const record = await this.admin.superAdmin.findUnique({ where: { email } });
    if (!record || !record.isActive) return;
    const url = await this.issuePasswordLink(record.id, PASSWORD_RESET_TTL_MS);
    const { html, text } = renderAdminEmail(
      [
        `Hola, ${record.fullName}:`,
        'Has pedido cambiar tu contraseña del panel de administración de TrasterOS.',
        `[[boton: Elegir una contraseña nueva | ${url}]]`,
        'El enlace caduca en 1 hora. Si no lo has pedido tú, ignora este correo y tu contraseña seguirá igual.',
      ].join('\n\n'),
    );
    await this.email.sendRendered({
      to: record.email,
      kind: 'password_reset',
      aboutTenantId: null,
      subject: 'Cambia tu contraseña del panel de TrasterOS',
      html,
      text,
    });
    await this.audit.record({
      superAdminId: record.id,
      action: 'admin.password.reset_requested',
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /** El enlace vale una vez y cierra todas las sesiones abiertas. */
  async resetPassword(
    input: { token: string; newPassword: string },
    meta: SuperAdminLoginMeta = {},
  ): Promise<void> {
    const invalid = new BadRequestException({
      code: 'invalid_token',
      message: 'El enlace no es válido o ha caducado',
    });
    await this.blocks.assertAllowed({ ...meta, error: invalid });
    const [adminId, secret] = input.token.split('.');
    if (!adminId || !secret || !/^[0-9a-f-]{36}$/i.test(adminId)) throw invalid;
    const record = await this.admin.superAdmin.findUnique({ where: { id: adminId } });
    // Una invitación sin aceptar todavía no está activa: aceptarla la activa.
    const invited = !!record && !record.isActive && !!record.invitedAt;
    if (
      !record ||
      (!record.isActive && !invited) ||
      !record.passwordResetTokenHash ||
      !record.passwordResetExpiresAt ||
      record.passwordResetExpiresAt.getTime() < Date.now() ||
      !(await argonVerify(record.passwordResetTokenHash, secret))
    ) {
      throw invalid;
    }
    // Dos envíos a la vez con el mismo enlace: solo gana uno.
    const claimed = await this.admin.superAdmin.updateMany({
      where: { id: adminId, passwordResetTokenHash: record.passwordResetTokenHash },
      data: {
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
        ...(invited ? { isActive: true, invitedAt: null } : {}),
      },
    });
    if (claimed.count !== 1) throw invalid;
    await this.storePassword(adminId, input.newPassword);
    // Recuperar la contraseña quita el freno de la cuenta.
    await this.accountThrottle.clear({ surface: 'admin', email: record.email, ...meta });
    await this.audit.record({
      superAdminId: adminId,
      action: invited ? 'admin.super_admin.invitation_accepted' : 'admin.password.reset',
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  /** Correo al titular cuando se frena su cuenta (como mucho uno al día). */
  private async noticeAccountLocked(account: AccountRef, email: string): Promise<void> {
    if (!(await this.accountThrottle.claimNotice(account))) return;
    const url = `${this.config.get('WEB_BASE_URL', { infer: true })}/admin/login`;
    const text =
      `Hemos frenado durante ${ACCOUNT_LOCK_MINUTES} minutos los intentos de entrar en tu cuenta del panel admin ` +
      `después de ${ACCOUNT_MAX_ATTEMPTS} contraseñas incorrectas seguidas.\n\n` +
      `Si has sido tú, espera o restablece la contraseña (con eso puedes entrar ya).\n\n${url}`;
    respondThenRun(this.logger, 'account-locked-email', () =>
      this.email.sendRendered({
        to: email,
        kind: 'password_reset',
        subject: 'Intentos de entrada en tu cuenta del panel admin',
        text,
        html: `<p>${escapeHtml(text).replace(/\n\n/g, '</p><p>')}</p>`,
      }),
    );
  }

  private async storePassword(adminId: string, password: string): Promise<void> {
    await this.admin.superAdmin.update({
      where: { id: adminId },
      data: {
        passwordHash: await argonHash(password),
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
        // Quien recupera su cuenta no deja en el aire un email pedido por otro.
        ...NO_EMAIL_CHANGE,
      },
    });
    await this.sessions.revokeAll({ superAdminId: adminId, reason: 'password_changed' });
  }

  private async issuePasswordLink(adminId: string, ttlMs: number): Promise<string> {
    const secret = randomBytes(32).toString('base64url');
    await this.admin.superAdmin.update({
      where: { id: adminId },
      data: {
        passwordResetTokenHash: await argonHash(secret),
        passwordResetExpiresAt: new Date(Date.now() + ttlMs),
      },
    });
    const webBase = this.config.get('WEB_BASE_URL', { infer: true });
    return `${webBase}/admin/reset-password/${adminId}.${secret}`;
  }

  private async sendInvitation(record: SuperAdmin): Promise<SuperAdminEmailResultDto> {
    const url = await this.issuePasswordLink(record.id, INVITATION_TTL_MS);
    return this.deliver(record.email, 'Tu acceso al panel de TrasterOS', [
      `Hola, ${record.fullName}:`,
      'Te han invitado al panel de administración de TrasterOS. Tu cuenta se activa cuando elijas tu contraseña.',
      `[[boton: Elegir mi contraseña | ${url}]]`,
      'El enlace caduca en 7 días. Si caduca, pide que te reenvíen la invitación.',
    ]);
  }

  /** Envía un correo de cuenta y dice si ha salido, sin romper la acción. */
  private async deliver(
    to: string,
    subject: string,
    paragraphs: string[],
  ): Promise<SuperAdminEmailResultDto> {
    const { html, text } = renderAdminEmail(paragraphs.join('\n\n'));
    try {
      const result = await this.email.sendRendered({
        to,
        kind: 'invitation',
        aboutTenantId: null,
        subject,
        html,
        text,
      });
      return { emailSent: !result.suppressed, emailError: result.suppressed ?? null };
    } catch (err) {
      this.logger.warn(`Correo de cuenta sin enviar: ${(err as Error).message}`);
      return { emailSent: false, emailError: 'El proveedor de correo no ha aceptado el envío' };
    }
  }

  private recordFailedLogin(
    email: string,
    reason: string,
    meta: SuperAdminLoginMeta,
  ): Promise<void> {
    return this.securityEvents.record({
      eventType: 'admin_login_failed',
      emailAttempted: email,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      reason,
    });
  }

  // ============================ gestión ====================================

  /**
   * Un cambio sobre la cuenta de otra persona. La cuenta propietaria está vetada
   * salvo que se diga (`allowOwner`). Van en fila (candado) y se vuelve
   * a comprobar dentro que quien actúa sigue siendo superadmin activo: así dos
   * superadmins que se desactivan el uno al otro a la vez no dejan la plataforma
   * sin ninguno. Como nadie se toca a sí mismo, siempre queda quien actúa.
   */
  private manage<T>(
    args: { actorId: string; targetId: string; selfMessage?: string; allowOwner?: boolean },
    run: (tx: Prisma.TransactionClient, target: SuperAdmin) => Promise<T>,
  ): Promise<T> {
    return this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('super-admin-team'))`;
      const target = await tx.superAdmin.findUnique({ where: { id: args.targetId } });
      if (!target) throw notFound();
      if (args.targetId === args.actorId) {
        throw new BadRequestException({
          code: 'cannot_modify_self',
          message: args.selfMessage ?? 'No puedes modificar tu propia cuenta',
        });
      }
      const actor = await tx.superAdmin.findUnique({
        where: { id: args.actorId },
        select: { isActive: true, role: true },
      });
      if (!actor?.isActive || actor.role !== 'superadmin') {
        throw new ForbiddenException({
          code: 'insufficient_super_admin_role',
          message: 'Tu cuenta ya no puede hacer este cambio',
        });
      }
      // La cuenta propietaria solo la toca ella misma (o el comando del servidor).
      if (target.isOwner && !args.allowOwner) throw ownerProtected();
      return run(tx, target);
    });
  }

  /**
   * Activa o desactiva una cuenta. Desactivar cierra sus sesiones y anula el
   * enlace de contraseña que tuviera; reactivar le obliga a elegir una nueva.
   * Pedir el estado que ya tiene no hace nada (`changed: false`).
   */
  async setActive(args: { actorId: string; targetId: string; isActive: boolean }): Promise<{
    admin: SuperAdminDto;
    changed: boolean;
    sessionsClosed: number;
    supportSessionsClosed: number;
  }> {
    // La contraseña anterior deja de valer al reactivar (se calcula fuera del candado).
    const unusable = args.isActive ? await argonHash(randomBytes(32).toString('base64url')) : null;
    return this.manage(args, async (tx, target) => {
      if (args.isActive && !target.isActive && target.invitedAt) {
        throw new BadRequestException({
          code: 'invitation_pending',
          message: 'Aún no ha aceptado la invitación: reenvíasela',
        });
      }
      if (target.isActive === args.isActive) {
        return {
          admin: this.toDto(target),
          changed: false,
          sessionsClosed: 0,
          supportSessionsClosed: 0,
        };
      }
      const now = new Date();
      const updated = await tx.superAdmin.update({
        where: { id: target.id },
        data: {
          isActive: args.isActive,
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
          ...NO_EMAIL_CHANGE,
          // Si se reactiva antes de que caduquen, sus access tokens no reviven.
          tokensValidAfter: now,
          ...(unusable ? { passwordHash: unusable } : {}),
        },
      });
      const openSessions = await tx.superAdminSession.count({
        where: {
          superAdminId: target.id,
          revokedAt: null,
          rotatedAt: null,
          expiresAt: { gt: now },
        },
      });
      await tx.superAdminSession.deleteMany({ where: { superAdminId: target.id } });
      // Sus sesiones de soporte abiertas tampoco siguen vivas.
      const support = await tx.impersonationLog.updateMany({
        where: { superAdminId: target.id, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      return {
        admin: this.toDto(updated),
        changed: true,
        sessionsClosed: openSessions,
        supportSessionsClosed: support.count,
      };
    });
  }

  /** Tras reactivar: el enlace para elegir una contraseña nueva. */
  async sendReactivationEmail(id: string): Promise<SuperAdminEmailResultDto> {
    const record = await this.findOrThrow(id);
    const url = await this.issuePasswordLink(record.id, INVITATION_TTL_MS);
    return this.deliver(record.email, 'Tu cuenta del panel de TrasterOS vuelve a estar activa', [
      `Hola, ${record.fullName}:`,
      'Han reactivado tu cuenta del panel de administración. La contraseña anterior ya no vale: elige una nueva.',
      `[[boton: Elegir una contraseña nueva | ${url}]]`,
      'El enlace caduca en 7 días. Después puedes pedir otro con «He olvidado mi contraseña».',
    ]);
  }

  /** Cambia el rol. Nadie se cambia el suyo ni se queda la plataforma sin superadmin. */
  async setRole(args: {
    actorId: string;
    targetId: string;
    role: SuperAdminRoleValue;
  }): Promise<{ admin: SuperAdminDto; previousRole: SuperAdminRoleValue; changed: boolean }> {
    return this.manage(
      { ...args, selfMessage: 'No puedes cambiar tu propio rol' },
      async (tx, target) => {
        // Un comercial tiene código, cartera y comisiones: se gestiona en «Equipo comercial».
        if ((target.role === 'sales') !== (args.role === 'sales')) {
          throw new BadRequestException({
            code: 'sales_role_locked',
            message: 'Los comerciales se dan de alta y de baja en «Equipo comercial»',
          });
        }
        if (target.role === args.role) {
          return { admin: this.toDto(target), previousRole: target.role, changed: false };
        }
        const updated = await tx.superAdmin.update({
          where: { id: target.id },
          data: { role: args.role },
        });
        // Con otro rol, las sesiones de soporte que abrió con el anterior se cierran.
        await tx.impersonationLog.updateMany({
          where: { superAdminId: target.id, revokedAt: null, expiresAt: { gt: new Date() } },
          data: { revokedAt: new Date() },
        });
        return { admin: this.toDto(updated), previousRole: target.role, changed: true };
      },
    );
  }

  /**
   * Corrige el nombre o el email. El email de una cuenta en uso no cambia hasta
   * que lo confirman desde la dirección nueva (`sendEmailConfirmation`); el de
   * una invitación sin aceptar cambia ya, porque aceptarla es la confirmación.
   * A la cuenta propietaria, otra persona solo le puede corregir el nombre.
   */
  async updateDetails(args: {
    actorId: string;
    targetId: string;
    fullName?: string | undefined;
    email?: string | undefined;
  }): Promise<{
    admin: SuperAdminDto;
    changes: {
      fullName?: { before: string; after: string };
      /** Cambiado ya (invitación sin aceptar). */
      email?: { before: string; after: string };
      /** Pendiente de que lo confirmen desde la dirección nueva. */
      pendingEmail?: { before: string; after: string };
    };
  }> {
    const apply = async (tx: Prisma.TransactionClient, target: SuperAdmin) => {
      const fullName =
        args.fullName && args.fullName !== target.fullName ? args.fullName : undefined;
      const email = args.email && args.email !== target.email ? args.email : undefined;
      if (email && target.isOwner && args.actorId !== target.id) throw ownerProtected();
      if (email && (await tx.superAdmin.findUnique({ where: { email }, select: { id: true } }))) {
        throw emailTaken();
      }
      const invited = !target.isActive && !!target.invitedAt;
      const updated = await tx.superAdmin.update({
        where: { id: target.id },
        data: {
          ...(fullName ? { fullName } : {}),
          ...(email
            ? invited
              ? { email, passwordResetTokenHash: null }
              : {
                  pendingEmail: email,
                  emailChangeTokenHash: null,
                  emailChangeExpiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS),
                }
            : {}),
        },
      });
      const change = email ? { before: target.email, after: email } : null;
      return {
        admin: this.toDto(updated),
        changes: {
          ...(fullName ? { fullName: { before: target.fullName, after: fullName } } : {}),
          ...(change ? (invited ? { email: change } : { pendingEmail: change }) : {}),
        },
      };
    };
    try {
      if (args.actorId === args.targetId) {
        const target = await this.findOrThrow(args.targetId);
        return await this.admin.$transaction((tx) => apply(tx, target));
      }
      return await this.manage({ ...args, allowOwner: true }, apply);
    } catch (err) {
      if (isUniqueViolation(err)) throw emailTaken();
      throw err;
    }
  }

  /** Aviso a la dirección anterior de que la cuenta ha pasado a otra. */
  async notifyEmailChanged(oldEmail: string, newEmail: string): Promise<void> {
    await this.deliver(oldEmail, 'Han cambiado el email de tu cuenta del panel de TrasterOS', [
      'Hola:',
      `Tu cuenta del panel de administración de TrasterOS ha pasado a la dirección ${newEmail}.`,
      'Si no lo esperabas, háblalo con quien administra la plataforma.',
    ]);
  }

  // ========================== cambio de email ==============================

  /**
   * Envía a la dirección nueva el enlace para confirmar y avisa a la actual.
   * Devuelve si el del enlace ha salido.
   */
  async sendEmailConfirmation(id: string): Promise<SuperAdminEmailResultDto> {
    const record = await this.findOrThrow(id);
    const email = record.pendingEmail;
    if (!email) return { emailSent: false, emailError: null };
    const secret = randomBytes(32).toString('base64url');
    await this.admin.superAdmin.update({
      where: { id },
      data: {
        emailChangeTokenHash: await argonHash(secret),
        emailChangeExpiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS),
      },
    });
    const url = `${this.config.get('WEB_BASE_URL', { infer: true })}/admin/confirm-email/${id}.${secret}`;
    await this.deliver(
      record.email,
      'Han pedido cambiar el email de tu cuenta del panel de TrasterOS',
      [
        'Hola:',
        `Han pedido que tu cuenta del panel de administración de TrasterOS pase a la dirección ${email}.`,
        'No cambia nada hasta que se confirme desde esa dirección. Si no lo esperabas, háblalo con quien administra la plataforma.',
      ],
    );
    return this.deliver(email, 'Confirma tu email del panel de TrasterOS', [
      `Hola, ${record.fullName}:`,
      'Confirma que esta dirección es tuya para usarla en el panel de administración de TrasterOS.',
      `[[boton: Confirmar este email | ${url}]]`,
      'El enlace caduca en 24 horas. Hasta entonces sigues entrando con el email anterior.',
    ]);
  }

  /** El enlace de la dirección nueva: vale una vez. */
  async confirmEmailChange(token: string, meta: SuperAdminLoginMeta = {}): Promise<void> {
    const invalid = new BadRequestException({
      code: 'invalid_token',
      message: 'El enlace no es válido o ha caducado',
    });
    await this.blocks.assertAllowed({ ...meta, error: invalid });
    const [adminId, secret] = token.split('.');
    if (!adminId || !secret || !/^[0-9a-f-]{36}$/i.test(adminId)) throw invalid;
    const record = await this.admin.superAdmin.findUnique({ where: { id: adminId } });
    if (
      !record?.pendingEmail ||
      !record.emailChangeTokenHash ||
      !record.emailChangeExpiresAt ||
      record.emailChangeExpiresAt.getTime() < Date.now() ||
      !(await argonVerify(record.emailChangeTokenHash, secret))
    ) {
      throw invalid;
    }
    try {
      const claimed = await this.admin.superAdmin.updateMany({
        where: { id: adminId, emailChangeTokenHash: record.emailChangeTokenHash },
        data: {
          email: record.pendingEmail,
          ...NO_EMAIL_CHANGE,
          // Los enlaces de contraseña enviados al anterior dejan de valer.
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
        },
      });
      if (claimed.count !== 1) throw invalid;
    } catch (err) {
      if (isUniqueViolation(err)) throw emailTaken();
      throw err;
    }
    await this.audit.record({
      superAdminId: adminId,
      action: 'admin.super_admin.email_changed',
      targetType: 'super_admin',
      targetId: adminId,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      changes: { email: { before: record.email, after: record.pendingEmail } },
    });
    await this.notifyEmailChanged(record.email, record.pendingEmail);
  }

  /** Anula un cambio de email sin confirmar. Devuelve la dirección anulada. */
  async cancelEmailChange(args: { actorId: string; targetId: string }): Promise<string> {
    const target = await this.findOrThrow(args.targetId);
    if (target.isOwner && args.actorId !== target.id) throw ownerProtected();
    if (!target.pendingEmail) {
      throw new BadRequestException({
        code: 'no_email_change',
        message: 'Esa cuenta no tiene ningún cambio de email pendiente',
      });
    }
    await this.admin.superAdmin.update({ where: { id: target.id }, data: NO_EMAIL_CHANGE });
    return target.pendingEmail;
  }

  // ============================ propietaria ================================

  /**
   * Fija la cuenta propietaria. Si no hay ninguna, un superadmin puede marcar la
   * suya; si ya la hay, solo ella puede pasarla a otro superadmin activo. Para
   * cualquier otro caso (se ha perdido el acceso) está el comando del servidor.
   */
  async setOwner(args: { actorId: string; targetId: string; password: string }): Promise<{
    admin: SuperAdminDto;
    changed: boolean;
    previousOwnerId: string | null;
  }> {
    await this.assertActorPassword(args.actorId, args.password);
    return this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('super-admin-team'))`;
      const [actor, target, owner] = await Promise.all([
        tx.superAdmin.findUnique({ where: { id: args.actorId } }),
        tx.superAdmin.findUnique({ where: { id: args.targetId } }),
        tx.superAdmin.findFirst({ where: { isOwner: true } }),
      ]);
      if (!target) throw notFound();
      if (!actor?.isActive || actor.role !== 'superadmin') {
        throw new ForbiddenException({
          code: 'insufficient_super_admin_role',
          message: 'Tu cuenta ya no puede hacer este cambio',
        });
      }
      if (owner && owner.id !== actor.id) throw ownerProtected();
      if (!owner && target.id !== actor.id) {
        throw new BadRequestException({
          code: 'owner_claim_self',
          message: 'Todavía no hay cuenta propietaria: solo puedes marcar la tuya',
        });
      }
      if (!target.isActive || target.role !== 'superadmin') {
        throw new BadRequestException({
          code: 'owner_must_be_superadmin',
          message: 'La cuenta propietaria tiene que ser un superadmin activo',
        });
      }
      if (owner?.id === target.id) {
        return { admin: this.toDto(target), changed: false, previousOwnerId: owner.id };
      }
      if (owner) {
        await tx.superAdmin.update({ where: { id: owner.id }, data: { isOwner: false } });
      }
      const updated = await tx.superAdmin.update({
        where: { id: target.id },
        data: { isOwner: true },
      });
      return { admin: this.toDto(updated), changed: true, previousOwnerId: owner?.id ?? null };
    });
  }

  /** El paso extra de lo delicado: la contraseña de quien lo hace. */
  async assertActorPassword(actorId: string, password: string | undefined): Promise<void> {
    if (!password) {
      throw new ForbiddenException({
        code: 'password_required',
        message: 'Escribe tu contraseña para confirmarlo',
      });
    }
    const actor = await this.findOrThrow(actorId);
    if (!(await argonVerify(actor.passwordHash, password))) {
      throw new ForbiddenException({
        code: 'wrong_password',
        message: 'Tu contraseña no es correcta',
      });
    }
  }

  /**
   * Borra una cuenta creada por error (o cancela una invitación): solo si nunca
   * ha entrado y no tiene nada de ventas a su nombre. El resto se desactivan.
   */
  async remove(args: { actorId: string; targetId: string }): Promise<SuperAdminDto> {
    return this.manage(args, async (tx, target) => {
      const used = await tx.superAdminAuditLog.count({
        where: { superAdminId: target.id, action: { startsWith: 'admin.login.success' } },
      });
      if (target.lastLoginAt || used > 0) {
        throw new ConflictException({
          code: 'account_has_history',
          message: 'Esa cuenta ya se ha usado: desactívala en vez de borrarla',
        });
      }
      const [tenants, leads, items, settlements] = await Promise.all([
        tx.tenant.count({ where: { salesRepId: target.id } }),
        tx.platformLead.count({ where: { salesRepId: target.id } }),
        tx.salesCommissionItem.count({ where: { repId: target.id } }),
        tx.salesSettlement.count({ where: { repId: target.id } }),
      ]);
      if (tenants + leads + items + settlements > 0) {
        throw new ConflictException({
          code: 'account_has_portfolio',
          message: 'Tiene cartera o comisiones: pásalas a otro comercial antes de borrarla',
        });
      }
      await tx.superAdmin.delete({ where: { id: target.id } });
      return this.toDto(target);
    });
  }

  /**
   * Quita la verificación en dos pasos a otra cuenta (móvil perdido). Pide la
   * contraseña de quien lo hace y cierra las sesiones de la afectada.
   */
  async resetTwoFactor(args: {
    actorId: string;
    targetId: string;
    password: string;
  }): Promise<SuperAdminDto> {
    await this.assertActorPassword(args.actorId, args.password);
    const updated = await this.manage(
      { ...args, selfMessage: 'La tuya se desactiva desde «Seguridad»' },
      async (tx, target) => {
        if (!target.twoFactorEnabled) {
          throw new BadRequestException({
            code: 'not_enabled',
            message: 'Esa cuenta no tiene la verificación en dos pasos',
          });
        }
        await tx.superAdminRecoveryCode.deleteMany({ where: { superAdminId: target.id } });
        return tx.superAdmin.update({
          where: { id: target.id },
          data: {
            twoFactorSecretEncrypted: null,
            twoFactorPendingSecretEncrypted: null,
            twoFactorEnabled: false,
            twoFactorEnrolledAt: null,
            twoFactorLastStep: null,
            twoFactorFailedCount: 0,
            twoFactorFailedSince: null,
          },
        });
      },
    );
    await this.sessions.revokeAll({ superAdminId: updated.id, reason: 'two_factor_disabled' });
    return this.toDto(updated);
  }

  async findOrThrow(id: string): Promise<SuperAdmin> {
    const record = await this.admin.superAdmin.findUnique({ where: { id } });
    if (!record) throw notFound();
    return record;
  }

  // ============================ helpers ====================================

  toDto(record: SuperAdmin): SuperAdminDto {
    return {
      id: record.id,
      email: record.email,
      fullName: record.fullName,
      role: record.role,
      isActive: record.isActive,
      twoFactorEnabled: record.twoFactorEnabled,
      lastLoginAt: record.lastLoginAt ? record.lastLoginAt.toISOString() : null,
      createdAt: record.createdAt.toISOString(),
      invitation: invitationState(record),
      invitationExpiresAt:
        !record.isActive && record.invitedAt
          ? (record.passwordResetExpiresAt?.toISOString() ?? null)
          : null,
      isOwner: record.isOwner,
      pendingEmail:
        record.pendingEmail &&
        record.emailChangeExpiresAt &&
        record.emailChangeExpiresAt.getTime() > Date.now()
          ? record.pendingEmail
          : null,
      ...(record.role === 'sales' ? { salesCode: record.salesCode ?? null } : {}),
    };
  }
}

function notFound() {
  return new NotFoundException({
    code: 'super_admin_not_found',
    message: 'Super admin no encontrado',
  });
}

function emailTaken() {
  return new ConflictException({
    code: 'super_admin_exists',
    message: 'Ya existe un super admin con ese email',
  });
}

function ownerProtected() {
  return new ForbiddenException({
    code: 'owner_protected',
    message: 'Es la cuenta propietaria: solo ella puede cambiar eso',
  });
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
