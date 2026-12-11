import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { SuperAdminAuditService } from './super-admin-audit.service';

import type {
  AdminImpersonationActivityDto,
  AdminImpersonationSessionDto,
} from '@storageos/shared';

const SESSIONS_PAGE = 50;
const IMPERSONATION_TRACKED_SINCE = new Date('2026-11-04T00:00:00Z');
const ACTIVITY_LIMIT = 200;

const SESSION_INCLUDE = {
  superAdmin: { select: { fullName: true, email: true } },
  tenant: { select: { name: true, slug: true } },
} satisfies Prisma.ImpersonationLogInclude;

type SessionRow = Prisma.ImpersonationLogGetPayload<{ include: typeof SESSION_INCLUDE }>;

/**
 * Auditoría de impersonación: lista las sesiones (`impersonation_logs`) y, por
 * cada una, la actividad del tenant registrada en `audit_logs` durante la
 * ventana de la sesión `[createdAt, revokedAt ?? expiresAt]`.
 *
 * Desde `IMPERSONATION_TRACKED_SINCE` cada acción lleva su sesión
 * (`audit_logs.impersonation_id`). En las anteriores solo hay la ventana, que
 * incluye toda la actividad del tenant en ese rato.
 */
@Injectable()
export class AdminImpersonationAuditService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly superAdminAudit: SuperAdminAuditService,
  ) {}

  private toDto(
    r: SessionRow,
    actionsCount = 0,
    userNames: Map<string, string> = new Map(),
  ): AdminImpersonationSessionDto {
    return {
      id: r.id,
      superAdminId: r.superAdminId,
      superAdminName: r.superAdmin?.fullName ?? null,
      superAdminEmail: r.superAdmin?.email ?? null,
      tenantId: r.tenantId,
      tenantName: r.tenant.name,
      tenantSlug: r.tenant.slug,
      reason: r.reason,
      readOnly: r.readOnly,
      actionsCount,
      ipAddress: r.ipAddress,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      userId: r.userId,
      userName: r.userId ? (userNames.get(r.userId) ?? null) : null,
      live: !r.revokedAt && r.expiresAt.getTime() > Date.now(),
    };
  }

  private async userNamesOf(rows: SessionRow[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.map((r) => r.userId).filter((id): id is string => !!id))];
    if (ids.length === 0) return new Map();
    const users = await this.admin.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true, email: true },
    });
    return new Map(users.map((u) => [u.id, `${u.fullName} (${u.email})`]));
  }

  async listSessions(args: {
    tenantId?: string | undefined;
    superAdminId?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }): Promise<{ items: AdminImpersonationSessionDto[]; nextCursor: string | null }> {
    const limit = args.limit ?? SESSIONS_PAGE;
    const rows = await this.admin.impersonationLog.findMany({
      where: {
        ...(args.tenantId ? { tenantId: args.tenantId } : {}),
        ...(args.superAdminId ? { superAdminId: args.superAdminId } : {}),
      },
      include: SESSION_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
    });
    const items = rows.slice(0, limit);
    const counts = await this.admin.auditLog.groupBy({
      by: ['impersonationId'],
      where: { impersonationId: { in: items.map((r) => r.id) } },
      _count: { _all: true },
    });
    const countOf = (id: string): number =>
      counts.find((c) => c.impersonationId === id)?._count._all ?? 0;
    const names = await this.userNamesOf(items);
    return {
      items: items.map((r) => this.toDto(r, countOf(r.id), names)),
      nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
    };
  }

  /**
   * "Kill switch": corta una sesión de impersonación EN CURSO antes de que
   * expire sola. `revokedAt` existía en el esquema y se mostraba en el panel
   * (badge "Revocada"), pero nada lo escribía nunca — no había ninguna acción
   * real detrás. `JwtStrategy` ahora comprueba este campo en cada request de
   * un token de impersonación (ver `jwt.strategy.ts`), así que esto SÍ
   * invalida el JWT ya emitido, no solo el registro de auditoría.
   */
  async revoke(
    sessionId: string,
    args: {
      superAdminId: string;
      /**
       * Rol de quien la corta: un superadmin corta cualquiera; el resto, solo
       * las suyas.
       */
      role?: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<AdminImpersonationSessionDto> {
    const session = await this.admin.impersonationLog.findUnique({
      where: { id: sessionId },
      include: SESSION_INCLUDE,
    });
    if (!session) {
      throw new NotFoundException({ code: 'session_not_found', message: 'Sesión no encontrada' });
    }
    if (args.role && args.role !== 'superadmin' && session.superAdminId !== args.superAdminId) {
      throw new ForbiddenException({
        code: 'insufficient_super_admin_role',
        message: 'Solo un superadmin o quien la abrió puede cortar esta sesión.',
      });
    }
    if (session.revokedAt) {
      throw new BadRequestException({
        code: 'already_revoked',
        message: 'La sesión ya estaba revocada',
      });
    }
    // Cortarla ahora le pondría una hora de fin posterior a la real.
    if (session.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({
        code: 'already_expired',
        message: 'La sesión ya había caducado',
      });
    }
    const updated = await this.admin.impersonationLog.update({
      where: { id: sessionId },
      data: { revokedAt: new Date() },
      include: SESSION_INCLUDE,
    });
    await this.superAdminAudit.record({
      superAdminId: args.superAdminId,
      action: 'admin.impersonation.revoked',
      targetType: 'tenant',
      targetId: session.tenantId,
      targetTenantId: session.tenantId,
      ipAddress: args.ipAddress ?? null,
      userAgent: args.userAgent ?? null,
      changes: { sessionId, originalSuperAdminId: session.superAdminId },
    });
    return this.toDto(updated);
  }

  /** «Cortar todas»: ver el controlador. */
  async revokeAll(args: {
    superAdminId: string;
    role: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ closed: number }> {
    const demo = await this.admin.platformSalesSettings.findFirst({
      select: { demoTenantId: true },
    });
    const live = await this.admin.impersonationLog.findMany({
      where: {
        revokedAt: null,
        expiresAt: { gt: new Date() },
        ...(args.role === 'superadmin' ? {} : { superAdminId: args.superAdminId }),
        ...(demo?.demoTenantId ? { tenantId: { not: demo.demoTenantId } } : {}),
      },
      select: { id: true, tenantId: true, superAdminId: true },
    });
    let closed = 0;
    for (const session of live) {
      const updated = await this.admin.impersonationLog.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (updated.count === 0) continue;
      closed += 1;
      await this.superAdminAudit.record({
        superAdminId: args.superAdminId,
        action: 'admin.impersonation.revoked',
        targetType: 'tenant',
        targetId: session.tenantId,
        targetTenantId: session.tenantId,
        ipAddress: args.ipAddress ?? null,
        userAgent: args.userAgent ?? null,
        changes: { sessionId: session.id, originalSuperAdminId: session.superAdminId, all: true },
      });
    }
    return { closed };
  }

  /** «Salir» desde la propia sesión de soporte: se cierra también en el servidor. */
  async endOwn(
    sessionId: string,
    meta: { ipAddress?: string | null; userAgent?: string | null },
  ): Promise<void> {
    const closed = await this.admin.impersonationLog.updateMany({
      where: { id: sessionId, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { revokedAt: new Date() },
    });
    if (closed.count === 0) return;
    const session = await this.admin.impersonationLog.findUniqueOrThrow({
      where: { id: sessionId },
      select: { superAdminId: true, tenantId: true },
    });
    await this.superAdminAudit.record({
      superAdminId: session.superAdminId,
      action: 'admin.impersonation.ended',
      targetType: 'tenant',
      targetId: session.tenantId,
      targetTenantId: session.tenantId,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
      changes: { sessionId },
    });
  }

  /** Actividad del tenant durante la ventana de la sesión de impersonación. */
  async getActivity(sessionId: string): Promise<AdminImpersonationActivityDto[]> {
    const session = await this.admin.impersonationLog.findUnique({ where: { id: sessionId } });
    if (!session) {
      throw new NotFoundException({ code: 'session_not_found', message: 'Sesión no encontrada' });
    }
    const windowEnd = session.revokedAt ?? session.expiresAt;
    const rows = await this.admin.auditLog.findMany({
      where:
        session.createdAt >= IMPERSONATION_TRACKED_SINCE
          ? { impersonationId: session.id }
          : {
              tenantId: session.tenantId,
              occurredAt: { gte: session.createdAt, lte: windowEnd },
            },
      include: { user: { select: { fullName: true } } },
      orderBy: { occurredAt: 'desc' },
      take: ACTIVITY_LIMIT,
    });
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      userName: r.user?.fullName ?? null,
      occurredAt: r.occurredAt.toISOString(),
    }));
  }
}
