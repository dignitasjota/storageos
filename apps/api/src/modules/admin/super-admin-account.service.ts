import { Injectable, NotFoundException } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { adminTwoFactorDeadline } from './admin-two-factor-policy';
import { SuperAdminSessionsService } from './super-admin-sessions.service';
import { SuperAdminService } from './super-admin.service';

import type { SuperAdminAccountDetailDto } from '@storageos/shared';

const RECENT_ACTIONS = 20;
const DEVICES = 30;

/** La ficha de una cuenta del panel: solo lectura. */
@Injectable()
export class SuperAdminAccountService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly admins: SuperAdminService,
    private readonly sessions: SuperAdminSessionsService,
  ) {}

  async detail(id: string, currentSessionId: string | null): Promise<SuperAdminAccountDetailDto> {
    const record = await this.admin.superAdmin.findUnique({ where: { id } });
    if (!record) {
      throw new NotFoundException({
        code: 'super_admin_not_found',
        message: 'Super admin no encontrado',
      });
    }
    const [sessions, lastSession, devices, actions, counts, recoveryCodesLeft, settings] =
      await Promise.all([
        this.sessions.listOpen(id, currentSessionId),
        // Cada renovación crea una sesión: la más reciente es el último uso.
        this.admin.superAdminSession.findFirst({
          where: { superAdminId: id },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        }),
        this.admin.superAdminKnownDevice.findMany({
          where: { superAdminId: id },
          orderBy: { lastSeenAt: 'desc' },
          take: DEVICES,
        }),
        this.admin.superAdminAuditLog.findMany({
          where: { superAdminId: id },
          orderBy: { occurredAt: 'desc' },
          take: RECENT_ACTIONS,
        }),
        this.admin.$queryRaw<{ actions: number; days: number }[]>`
          SELECT count(*)::int AS actions,
                 count(DISTINCT (occurred_at AT TIME ZONE 'Europe/Madrid')::date)::int AS days
          FROM super_admin_audit_logs
          WHERE super_admin_id = ${id}::uuid AND occurred_at >= now() - interval '30 days'`,
        this.admin.superAdminRecoveryCode.count({ where: { superAdminId: id, usedAt: null } }),
        this.admin.platformSecuritySettings.findFirst(),
      ]);

    const tenantIds = [...new Set(actions.flatMap((a) => a.targetTenantId ?? []))];
    const tenants = tenantIds.length
      ? await this.admin.tenant.findMany({
          where: { id: { in: tenantIds } },
          select: { id: true, name: true },
        })
      : [];
    const tenantName = new Map(tenants.map((t) => [t.id, t.name]));

    // Un comercial la tiene obligatoria salvo exención; el resto, según la política.
    const policyDeadline = settings ? adminTwoFactorDeadline(settings, record.createdAt) : null;
    const sales = record.role === 'sales';
    const required = sales ? !record.salesTwoFactorExempt : policyDeadline !== null;

    const uses = [record.lastLoginAt, lastSession?.createdAt].filter((d): d is Date => !!d);
    const lastActiveAt = uses.length
      ? new Date(Math.max(...uses.map((d) => d.getTime()))).toISOString()
      : null;

    return {
      account: { ...this.admins.toDto(record), lastActiveAt },
      activity: {
        lastLoginAt: record.lastLoginAt?.toISOString() ?? null,
        lastActiveAt,
        actionsLast30Days: counts[0]?.actions ?? 0,
        activeDaysLast30: counts[0]?.days ?? 0,
      },
      twoFactor: {
        enabled: record.twoFactorEnabled,
        enrolledAt: record.twoFactorEnrolledAt?.toISOString() ?? null,
        required,
        deadline:
          required && !record.twoFactorEnabled && !sales
            ? (policyDeadline?.toISOString() ?? null)
            : null,
        recoveryCodesLeft: record.twoFactorEnabled ? recoveryCodesLeft : 0,
      },
      sessions,
      devices: devices.map((d) => ({
        kind: d.kind === 'ip' ? 'ip' : 'device',
        value: d.value,
        firstSeenAt: d.firstSeenAt.toISOString(),
        lastSeenAt: d.lastSeenAt.toISOString(),
      })),
      recentActions: actions.map((a) => ({
        id: a.id,
        action: a.action,
        occurredAt: a.occurredAt.toISOString(),
        ipAddress: a.ipAddress,
        tenantName: a.targetTenantId ? (tenantName.get(a.targetTenantId) ?? null) : null,
      })),
    };
  }
}
