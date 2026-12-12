import { Injectable } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { TENANT_HIDDEN_ACTIONS, TENANT_HIDDEN_PREFIX } from './audit-log.service';

import type { SupportAccessListDto } from '@storageos/shared';

const PAGE = 20;
const CHANGES_PER_SESSION = 50;
/** Desde entonces cada cambio guarda su sesión de soporte. */
const TRACKED_SINCE = new Date('2026-11-04T00:00:00Z');

/**
 * Sesiones de soporte de un negocio para su propietario. Va por la conexión de
 * administración (`impersonation_logs` no es del rol de la app), siempre
 * filtrando por el tenant del token, y solo devuelve lo que se puede enseñar:
 * ni el motivo interno, ni quién del equipo fue, ni la IP.
 */
@Injectable()
export class SupportAccessService {
  constructor(private readonly admin: PrismaAdminService) {}

  async list(tenantId: string, cursor?: string): Promise<SupportAccessListDto> {
    // La cuenta de demostración la abren los comerciales para enseñarla: no son
    // accesos del soporte a la cuenta de nadie.
    const demo = await this.admin.platformSalesSettings.count({
      where: { demoTenantId: tenantId },
    });
    if (demo > 0) return { items: [], nextCursor: null };

    const rows = await this.admin.impersonationLog.findMany({
      where: { tenantId },
      select: {
        id: true,
        createdAt: true,
        expiresAt: true,
        revokedAt: true,
        readOnly: true,
        userId: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: PAGE + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, PAGE);
    const userIds = page.map((r) => r.userId).filter((id): id is string => !!id);
    const users = userIds.length
      ? await this.admin.user.findMany({
          where: { tenantId, id: { in: userIds } },
          select: { id: true, fullName: true },
        })
      : [];

    const items = await Promise.all(
      page.map(async (s) => {
        const where = {
          tenantId,
          impersonationId: s.id,
          NOT: { action: { startsWith: TENANT_HIDDEN_PREFIX } },
          action: { notIn: TENANT_HIDDEN_ACTIONS },
        };
        const [changes, changesCount] = await Promise.all([
          this.admin.auditLog.findMany({
            where,
            select: { id: true, action: true, entityType: true, entityId: true, occurredAt: true },
            orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
            take: CHANGES_PER_SESSION,
          }),
          this.admin.auditLog.count({ where }),
        ]);
        const ended = s.revokedAt ?? (s.expiresAt.getTime() <= Date.now() ? s.expiresAt : null);
        return {
          id: s.id,
          startedAt: s.createdAt.toISOString(),
          endedAt: ended?.toISOString() ?? null,
          expiresAt: s.expiresAt.toISOString(),
          readOnly: s.readOnly,
          asUserName: users.find((u) => u.id === s.userId)?.fullName ?? null,
          changes: changes.map((c) => ({
            id: c.id,
            action: c.action,
            entityType: c.entityType,
            entityId: c.entityId,
            createdAt: c.occurredAt.toISOString(),
          })),
          changesCount,
          withoutDetail: !s.readOnly && s.createdAt < TRACKED_SINCE,
        };
      }),
    );
    return { items, nextCursor: rows.length > PAGE ? (page[page.length - 1]?.id ?? null) : null };
  }
}
