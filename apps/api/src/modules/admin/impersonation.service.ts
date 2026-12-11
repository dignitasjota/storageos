import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  permissionsForRole,
  renderAdminEmail,
  type ImpersonationTokenDto,
  type Permission,
  type UserRole,
} from '@storageos/shared';

import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';

import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Env } from '../../config/env.schema';

/** Varias entradas seguidas del mismo super admin se avisan una sola vez. */
const OWNER_NOTICE_COOLDOWN_MS = 15 * 60_000;

const spainDateTime = (date: Date): string =>
  new Intl.DateTimeFormat('es-ES', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Madrid',
  }).format(date);

interface ImpersonateArgs {
  superAdminId: string;
  tenantId: string;
  reason: string;
  /** Solo lectura: permisos de `readonly` y el API rechaza las escrituras. */
  readOnly?: boolean;
  /** Entrar como este usuario (activo del tenant); sin él, el propietario. */
  userId?: string | undefined;
  /** Sin aviso al propietario (la cuenta de demostración de los comerciales). */
  skipOwnerNotice?: boolean;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Impersonacion controlada de un super admin a un tenant.
 *
 * Decision de diseño: el JWT emitido es compatible con `JwtStrategy` (mismo
 * shape `{ sub, tenantId, role }` y firmado con `JWT_ACCESS_SECRET`) para
 * que el resto de la API lo acepte sin tocar guards. Añadimos:
 *   - `purpose: 'impersonation'` -> rastreable.
 *   - `superAdminId: <id>` -> quien impersona, para audit.
 *   - `sub: <usuario real>` -> el elegido o el propietario: las acciones se
 *     auditan con su id y con la sesión (`audit_logs.impersonation_id`).
 *
 * Persistimos un `ImpersonationLog` con `expiresAt = now + IMPERSONATION_TTL_SECONDS`
 * para auditoria. La expiracion real del JWT viene del propio token.
 */
@Injectable()
export class ImpersonationService {
  private readonly logger = new Logger(ImpersonationService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    private readonly superAdminAudit: SuperAdminAuditService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
  ) {}

  async impersonate(args: ImpersonateArgs): Promise<ImpersonationTokenDto> {
    const tenant = await this.admin.tenant.findUnique({ where: { id: args.tenantId } });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({
        code: 'tenant_not_found',
        message: 'Tenant no encontrado',
      });
    }
    // Un tenant dado de baja (aún sin anonimizar) solo consulta, igual que sus
    // usuarios: se puede mirar, no cambiar nada. Suspended sí admite cambios a
    // propósito (soporte entra a arreglar cosas antes de reactivar).
    if (tenant.status === 'cancelled' && !args.readOnly) {
      throw new BadRequestException({
        code: 'tenant_cancelled_read_only',
        message: 'El negocio está dado de baja: solo se puede entrar en solo lectura.',
      });
    }
    // Como un usuario concreto: con sus permisos y su alcance por local.
    let asUser: {
      id: string;
      role: UserRole;
      fullName: string;
      permissions: Permission[];
    } | null = null;
    if (args.userId) {
      const u = await this.admin.user.findFirst({
        where: { id: args.userId, tenantId: tenant.id },
        select: {
          id: true,
          role: true,
          isActive: true,
          fullName: true,
          tenantRole: { select: { permissions: true } },
        },
      });
      if (!u) {
        throw new NotFoundException({ code: 'user_not_found', message: 'Usuario no encontrado' });
      }
      if (!u.isActive) {
        throw new BadRequestException({
          code: 'user_inactive',
          message: 'Ese usuario está desactivado.',
        });
      }
      const role = u.role as UserRole;
      asUser = {
        id: u.id,
        role,
        fullName: u.fullName,
        permissions:
          u.tenantRole && role !== 'owner'
            ? (u.tenantRole.permissions as Permission[])
            : permissionsForRole(role),
      };
    }
    // El token va a nombre de un usuario real (las acciones quedan en
    // `audit_logs` con su id): el elegido o el propietario activo más antiguo.
    const owner = asUser
      ? null
      : await this.admin.user.findFirst({
          where: { tenantId: tenant.id, role: 'owner', isActive: true },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
    const subject = asUser?.id ?? owner?.id;
    if (!subject) {
      throw new ConflictException({
        code: 'tenant_without_owner',
        message:
          'Este negocio no tiene ningún propietario activo: elige otro usuario o reactiva al propietario.',
      });
    }
    const ttl = this.config.get('IMPERSONATION_TTL_SECONDS', { infer: true });
    const expiresAt = new Date(Date.now() + ttl * 1000);
    const wantsNotice = !args.readOnly && !args.skipOwnerNotice;

    const log = await this.admin.$transaction(async (tx) => {
      let notice: 'pending' | 'recent' | null = null;
      if (wantsNotice) {
        // Con candado: tres clics seguidos no son tres correos.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('impersonation-notice'), hashtext(${tenant.id}))`;
        const recent = await tx.impersonationLog.count({
          where: {
            tenantId: tenant.id,
            superAdminId: args.superAdminId,
            userId: asUser?.id ?? null,
            ownerNoticeStatus: { in: ['pending', 'sent'] },
            createdAt: { gt: new Date(Date.now() - OWNER_NOTICE_COOLDOWN_MS) },
          },
        });
        notice = recent > 0 ? 'recent' : 'pending';
      }
      return tx.impersonationLog.create({
        data: {
          superAdminId: args.superAdminId,
          tenantId: args.tenantId,
          reason: args.reason,
          readOnly: args.readOnly ?? false,
          userId: asUser?.id ?? null,
          ipAddress: args.ipAddress ?? null,
          userAgent: args.userAgent ?? null,
          expiresAt,
          ownerNoticeStatus: notice,
        },
      });
    });

    const accessToken = await this.jwt.signAsync(
      {
        tenantId: tenant.id,
        // Sin usuario elegido, los permisos del propietario: en solo lectura el
        // soporte ve todo lo que él ve (Suscripción, Configuración…) y es
        // `ImpersonationGuard` quien bloquea cualquier escritura. Con un
        // usuario, sus permisos (y su alcance por local, que `JwtStrategy`
        // lee de la base de datos).
        role: asUser?.role ?? 'owner',
        ...(asUser ? { permissions: asUser.permissions } : {}),
        purpose: 'impersonation',
        superAdminId: args.superAdminId,
        // Ata el JWT a su fila de `ImpersonationLog`: `JwtStrategy` la
        // consulta en cada request para poder cortar la sesión antes de que
        // expire sola (ver `AdminImpersonationAuditService.revoke`).
        impersonationId: log.id,
      },
      {
        subject,
        secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
        expiresIn: ttl,
      },
    );

    if (log.ownerNoticeStatus === 'pending') {
      void this.notifyOwners({
        sessionId: log.id,
        superAdminId: args.superAdminId,
        tenantId: tenant.id,
        tenantName: tenant.name,
        asUserName: asUser?.fullName ?? null,
        expiresAt,
      });
    }

    await this.audit.write({
      tenantId: tenant.id,
      userId: null,
      action: 'admin.impersonation.started',
      entityType: 'Tenant',
      entityId: tenant.id,
      changes: {
        superAdminId: args.superAdminId,
        reason: args.reason,
        readOnly: args.readOnly ?? false,
        expiresAt: expiresAt.toISOString(),
        ...(asUser ? { asUserId: asUser.id } : {}),
      },
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
    });

    // Log global del super admin tambien (sin tenant context): el audit
    // tenant queda en `audit_logs` y este queda en `super_admin_audit_logs`
    // para que un super admin pueda filtrar por su propia actividad.
    await this.superAdminAudit.record({
      superAdminId: args.superAdminId,
      action: 'admin.tenant.impersonate',
      targetType: 'tenant',
      targetId: tenant.id,
      targetTenantId: tenant.id,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
      changes: {
        reason: args.reason,
        readOnly: args.readOnly ?? false,
        expiresAt: expiresAt.toISOString(),
        ...(asUser ? { asUserId: asUser.id, asUserName: asUser.fullName } : {}),
      },
    });

    return {
      accessToken,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      expiresIn: ttl,
      readOnly: args.readOnly ?? false,
    };
  }

  /**
   * Entrar con permiso para hacer cambios se avisa a los propietarios (correo y
   * campana). El motivo es una nota interna: no se envía. No bloquea la entrada,
   * y queda apuntado si el correo salió.
   */
  private async notifyOwners(args: {
    sessionId: string;
    superAdminId: string;
    tenantId: string;
    tenantName: string;
    asUserName: string | null;
    expiresAt: Date;
  }): Promise<void> {
    let sent = 0;
    let problem = 'No hay ningún propietario activo';
    try {
      const owners = await this.admin.user.findMany({
        where: { tenantId: args.tenantId, role: 'owner', isActive: true },
        select: { id: true, email: true },
      });
      const until = spainDateTime(args.expiresAt);
      const { html, text } = renderAdminEmail(
        [
          `El equipo de soporte de TrasterOS ha entrado en la cuenta de ${args.tenantName} con permiso para hacer cambios${args.asUserName ? `, como ${args.asUserName}` : ''}.`,
          `El acceso termina como muy tarde el ${until} (hora de España).`,
          'Puedes ver cuándo ha entrado el soporte y qué ha cambiado en Configuración → Accesos del soporte.',
          'Si no esperabas este acceso, escríbenos desde Soporte en tu panel.',
        ].join('\n\n'),
      );
      for (const owner of owners) {
        await this.notifications
          .create(args.tenantId, {
            type: 'support.access',
            title: 'El soporte de TrasterOS ha entrado en tu cuenta',
            body: `Con permiso para hacer cambios, como muy tarde hasta el ${until}.`,
            link: '/settings/support-access',
            userId: owner.id,
            bellOnly: true,
          })
          .catch((err: Error) => this.logger.warn(`Aviso de impersonación: ${err.message}`));
        try {
          const result = await this.email.sendRendered({
            to: owner.email,
            kind: 'admin_message',
            aboutTenantId: args.tenantId,
            subject: 'El soporte de TrasterOS ha entrado en tu cuenta',
            html,
            text,
          });
          if (result.suppressed) problem = result.suppressed;
          else sent += 1;
        } catch (err) {
          problem = (err as Error).message;
        }
      }
    } catch (err) {
      problem = (err as Error).message;
    }
    try {
      await this.admin.impersonationLog.update({
        where: { id: args.sessionId },
        data: { ownerNoticeStatus: sent > 0 ? 'sent' : 'failed', ownerNoticeAt: new Date() },
      });
    } catch (err) {
      this.logger.warn(`Aviso de impersonación: ${(err as Error).message}`);
    }
    if (sent === 0) {
      this.logger.warn(`Aviso de impersonación no enviado (${args.tenantId}): ${problem}`);
      await this.superAdminAudit.record({
        superAdminId: args.superAdminId,
        action: 'admin.impersonation.notice_failed',
        targetType: 'tenant',
        targetId: args.tenantId,
        targetTenantId: args.tenantId,
        changes: { sessionId: args.sessionId, error: problem.slice(0, 300) },
      });
    }
  }
}
