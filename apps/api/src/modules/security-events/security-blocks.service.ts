import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { emailEquals, withSameEmail } from '../../common/insensitive-match';
import { verifyAgainstDummyHash } from '../../common/security/dummy-password';
import { normalizeIp } from '../../common/security/normalize-ip';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { SecurityEventsService } from './security-events.service';

import type { SecurityBlock } from '@storageos/database';
import type { CreateSecurityBlockInput, SecurityBlockDto } from '@storageos/shared';

export interface BlockCheckArgs {
  email?: string | null | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  tenantSlug?: string | null | undefined;
}

/**
 * Bloqueo manual de una IP o un email. Corta las entradas del equipo, del panel
 * admin y del área de clientes (contraseña y segundo paso), renovar la sesión,
 * recuperar la contraseña, registrarse y aceptar invitaciones. Quien está
 * bloqueado ve el mismo error que si los datos fueran malos, y el intento queda
 * en los eventos de seguridad.
 */
@Injectable()
export class SecurityBlocksService {
  private readonly logger = new Logger(SecurityBlocksService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly events: SecurityEventsService,
  ) {}

  /** ¿Está bloqueado este email o esta IP? Si lo está, deja el evento. */
  async isBlocked(args: BlockCheckArgs): Promise<boolean> {
    const email = args.email?.trim().toLowerCase() || null;
    const ip = args.ipAddress ? normalizeIp(args.ipAddress) : null;
    if (!email && !ip) return false;
    const block = await this.admin.securityBlock.findFirst({
      where: {
        OR: [
          ...(email ? [{ kind: 'email', value: email }] : []),
          ...(ip ? [{ kind: 'ip', value: ip }] : []),
        ],
        AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }],
      },
    });
    if (!block) return false;
    await this.events.recordOnce(`${ip ?? ''}|${email ?? ''}`, {
      eventType: 'login_blocked',
      emailAttempted: email,
      tenantSlugAttempted: args.tenantSlug ?? null,
      ipAddress: ip,
      userAgent: args.userAgent ?? null,
      reason: block.kind,
    });
    return true;
  }

  /**
   * Corta si está bloqueado. `error` es el mismo que daría la entrada con datos
   * malos; con `password`, además, se gasta el mismo tiempo en comprobarla, para
   * que no se note la diferencia.
   */
  async assertAllowed(
    args: BlockCheckArgs & { password?: string | undefined; error?: HttpException },
  ): Promise<void> {
    if (!(await this.isBlocked(args))) return;
    if (args.password !== undefined) await verifyAgainstDummyHash(args.password);
    throw args.error ?? new UnauthorizedException('Credenciales invalidas');
  }

  async list(): Promise<SecurityBlockDto[]> {
    const rows = await this.admin.securityBlock.findMany({
      where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      include: { createdBy: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => toDto(r, r.createdBy?.fullName ?? null));
  }

  /**
   * Nadie se bloquea a sí mismo ni a un super admin activo: se quedaría fuera.
   * Al bloquear un email se cierran además sus sesiones: si no, quien ya estaba
   * dentro seguía dentro y el bloqueo solo dejaba fuera a la persona de verdad.
   */
  async create(
    input: CreateSecurityBlockInput,
    actor: { id: string; ipAddress?: string | undefined },
  ): Promise<void> {
    const value = input.kind === 'ip' ? normalizeIp(input.value) : input.value;
    const ownIp = actor.ipAddress ? normalizeIp(actor.ipAddress) : null;
    const isAdminEmail =
      input.kind === 'email' &&
      (await this.admin.superAdmin.count({ where: { email: value, isActive: true } })) > 0;
    if (isAdminEmail || (input.kind === 'ip' && value === ownIp)) {
      throw new BadRequestException({
        code: 'cannot_block_self',
        message: 'No se puede bloquear tu IP ni el email de un super admin',
      });
    }
    if (input.kind === 'ip' && !input.confirmAdminIp) await this.assertNotAnAdminIp(value);
    const expiresAt = input.expiresInHours
      ? new Date(Date.now() + input.expiresInHours * 3_600_000)
      : null;
    if (!input.replace) await this.assertNotShorter(input.kind, value, expiresAt);
    const data = { reason: input.reason ?? null, expiresAt, createdById: actor.id };
    await this.admin.securityBlock.upsert({
      where: { kind_value: { kind: input.kind, value } },
      create: { kind: input.kind, value, ...data },
      update: data,
    });
    if (input.kind === 'email') await this.closeSessionsOf(value);
  }

  private async assertNotAnAdminIp(ip: string): Promise<void> {
    const sessions = await this.admin.superAdminSession.findMany({
      where: { revokedAt: null, rotatedAt: null, expiresAt: { gt: new Date() } },
      select: { ipAddress: true, superAdmin: { select: { fullName: true } } },
    });
    const names = [
      ...new Set(
        sessions
          .filter((s) => s.ipAddress && normalizeIp(s.ipAddress) === ip)
          .map((s) => s.superAdmin.fullName),
      ),
    ];
    if (names.length === 0) return;
    throw new ConflictException({
      code: 'ip_used_by_super_admin',
      message: `Desde esa IP hay sesiones abiertas del panel admin (${names.join(', ')}).`,
    });
  }

  private async assertNotShorter(kind: string, value: string, expiresAt: Date | null) {
    const current = await this.admin.securityBlock.findUnique({
      where: { kind_value: { kind, value } },
    });
    if (!current || (current.expiresAt && current.expiresAt <= new Date())) return;
    const shorter = expiresAt && (!current.expiresAt || current.expiresAt > expiresAt);
    if (!shorter) return;
    throw new ConflictException({
      code: 'block_would_shorten',
      message: current.expiresAt
        ? 'Ya está bloqueado durante más tiempo.'
        : 'Ya está bloqueado sin fecha de fin.',
    });
  }

  /** Panel del equipo y área de clientes. Un super admin no se puede bloquear. */
  private async closeSessionsOf(email: string): Promise<void> {
    const users = withSameEmail(
      await this.admin.user.findMany({
        where: { email: emailEquals(email) },
        select: { id: true, email: true },
      }),
      email,
    );
    const now = new Date();
    if (users.length > 0) {
      const ids = users.map((u) => u.id);
      await this.admin.$transaction([
        this.admin.session.updateMany({
          where: { userId: { in: ids }, revokedAt: null },
          data: { revokedAt: now, revokedReason: 'logout_all' },
        }),
        this.admin.user.updateMany({ where: { id: { in: ids } }, data: { tokensValidAfter: now } }),
        this.admin.pushSubscription.deleteMany({ where: { userId: { in: ids } } }),
        this.admin.telegramChat.deleteMany({ where: { userId: { in: ids } } }),
      ]);
    }
    const customers = withSameEmail(
      await this.admin.customer.findMany({
        where: { email: emailEquals(email) },
        select: { id: true, email: true },
      }),
      email,
    );
    if (customers.length > 0) {
      await this.admin.customer.updateMany({
        where: { id: { in: customers.map((c) => c.id) } },
        data: { portalSessionVersion: { increment: 1 } },
      });
    }
  }

  /** Devuelve lo que se ha quitado, para que quede en el registro de acciones. */
  async remove(id: string): Promise<SecurityBlockDto> {
    const row = await this.admin.securityBlock.findUnique({ where: { id } });
    const { count } = await this.admin.securityBlock.deleteMany({ where: { id } });
    if (!row || count === 0) {
      throw new NotFoundException({ code: 'block_not_found', message: 'Bloqueo no encontrado' });
    }
    return toDto(row, null);
  }

  /** Borra los caducados dejando en el registro qué eran. */
  async removeExpired(): Promise<void> {
    const expired = await this.admin.securityBlock.findMany({
      where: { expiresAt: { lt: new Date() } },
    });
    for (const row of expired) {
      const { count } = await this.admin.securityBlock.deleteMany({ where: { id: row.id } });
      if (count === 0) continue;
      try {
        await this.admin.superAdminAuditLog.create({
          data: {
            action: 'admin.security_block.expired',
            changes: {
              values: {
                kind: row.kind,
                value: row.value,
                reason: row.reason,
                expiresAt: row.expiresAt?.toISOString() ?? null,
              },
            },
          },
        });
      } catch (err) {
        this.logger.warn(`Registro del bloqueo caducado: ${(err as Error).message}`);
      }
    }
  }
}

function toDto(row: SecurityBlock, createdByName: string | null): SecurityBlockDto {
  return {
    id: row.id,
    kind: row.kind as SecurityBlockDto['kind'],
    value: row.value,
    reason: row.reason,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdByName,
    createdAt: row.createdAt.toISOString(),
  };
}
