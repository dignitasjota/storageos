import { Injectable, Logger } from '@nestjs/common';
import { AUTO_BLOCK_UNDO_DAYS, AUTO_BLOCK_WINDOW_MINUTES } from '@storageos/shared';

import { isPublicIp } from '../../common/security/is-public-ip';
import { normalizeIp } from '../../common/security/normalize-ip';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { SecurityBlocksService } from '../security-events/security-blocks.service';
import { SecurityEventsService } from '../security-events/security-events.service';

/** Cuánto atrás se mira para saber desde dónde entra un super admin. */
const ADMIN_IP_DAYS = 30;
/**
 * Con tantas personas distintas usando la aplicación desde una IP, es una
 * oficina o una red compartida: bloquearla dejaría fuera a quien no ha hecho nada.
 */
const SHARED_IP_USERS = 3;
const SHARED_IP_DAYS = 7;
const DAY_MS = 86_400_000;

export interface AutoBlockedIp {
  ip: string;
  count: number;
  hours: number;
}

/**
 * Bloqueo temporal de las IP que no paran de fallar. Encendido por defecto
 * (se apaga en Seguridad → Bloqueo automático). Lo ejecuta el escáner de alertas.
 *
 * Nunca bloquea: una IP interna, una desde la que haya entrado un super admin,
 * una compartida por varias personas, ni una que alguien haya desbloqueado a
 * mano hace poco.
 */
@Injectable()
export class SecurityAutoBlockService {
  private readonly logger = new Logger(SecurityAutoBlockService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly events: SecurityEventsService,
    private readonly blocks: SecurityBlocksService,
  ) {}

  /** Devuelve las IP que acaba de bloquear. */
  async run(): Promise<AutoBlockedIp[]> {
    const settings = await this.admin.platformSecuritySettings.findFirst();
    // Sin ajustes guardados está encendido, con los mismos valores que la base de datos.
    if (settings && !settings.autoBlockEnabled) return [];
    const threshold = settings?.autoBlockThreshold ?? 30;
    const since = new Date(Date.now() - AUTO_BLOCK_WINDOW_MINUTES * 60_000);
    const failing = await this.events.failingIps(since, threshold);
    if (failing.length === 0) return [];
    const adminIps = await this.superAdminIps();
    const blocked: AutoBlockedIp[] = [];
    for (const candidate of failing) {
      const ip = normalizeIp(candidate.ip);
      if (!isPublicIp(ip) || adminIps.has(ip)) continue;
      if (
        await this.blocks.wasRemovedSince(ip, new Date(Date.now() - AUTO_BLOCK_UNDO_DAYS * DAY_MS))
      ) {
        continue;
      }
      if (await this.isShared(ip)) continue;
      const reason = `${candidate.count} fallos en ${AUTO_BLOCK_WINDOW_MINUTES} minutos`;
      const hours = settings?.autoBlockHours ?? 24;
      if (!(await this.blocks.createAutomaticIpBlock(ip, hours, reason))) continue;
      await this.audit(ip, reason, hours);
      this.logger.warn(`IP bloqueada automáticamente: ${ip} (${reason})`);
      blocked.push({ ip, count: candidate.count, hours });
    }
    return blocked;
  }

  /** Las IP de las sesiones del panel abiertas o creadas en los últimos días. */
  private async superAdminIps(): Promise<Set<string>> {
    const now = new Date();
    const rows = await this.admin.superAdminSession.findMany({
      where: {
        ipAddress: { not: null },
        OR: [
          { revokedAt: null, rotatedAt: null, expiresAt: { gt: now } },
          { createdAt: { gte: new Date(now.getTime() - ADMIN_IP_DAYS * DAY_MS) } },
        ],
      },
      select: { ipAddress: true },
      distinct: ['ipAddress'],
    });
    return new Set(rows.map((r) => normalizeIp(r.ipAddress!)));
  }

  private async isShared(ip: string): Promise<boolean> {
    const users = await this.admin.session.findMany({
      where: {
        ipAddress: ip,
        lastUsedAt: { gte: new Date(Date.now() - SHARED_IP_DAYS * DAY_MS) },
      },
      select: { userId: true },
      distinct: ['userId'],
      take: SHARED_IP_USERS,
    });
    return users.length >= SHARED_IP_USERS;
  }

  private async audit(ip: string, reason: string, hours: number): Promise<void> {
    try {
      await this.admin.superAdminAuditLog.create({
        data: {
          action: 'admin.security_block.auto_created',
          changes: {
            targetLabel: ip,
            values: { kind: 'ip', value: ip, reason, expiresInHours: hours },
          },
        },
      });
    } catch (err) {
      this.logger.warn(`Registro del bloqueo automático: ${(err as Error).message}`);
    }
  }
}
