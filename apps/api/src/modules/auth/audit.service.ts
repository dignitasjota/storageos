import { isIP } from 'node:net';

import { Injectable, Logger } from '@nestjs/common';

import { impersonationContext } from '../../common/async-context/impersonation-context';
import {
  AUDIT_DETAIL_LOST,
  sanitizeAuditText,
  sanitizeAuditValue,
} from '../../common/audit-sanitize';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Prisma } from '@storageos/database';

export interface AuditEntry {
  tenantId: string;
  userId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  changes?: Prisma.InputJsonValue;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Servicio centralizado para escribir audit logs.
 *
 * Usa el cliente admin (bypass RLS) por dos razones:
 *   1. La escritura nunca debe fallar por falta de contexto de tenant
 *      (p. ej. justo despues de `register` cuando el caller aun no tiene
 *      sesion).
 *   2. Algunos flujos (refresh con sesion ya revocada) escriben con el
 *      `tenantId` resuelto pero sin que el caller sea de ese tenant.
 *
 * No propaga errores: si el insert falla, lo logueamos a stderr pero no
 * rompemos el flujo principal del usuario.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly admin: PrismaAdminService) {}

  async write(entry: AuditEntry): Promise<void> {
    const base = {
      tenantId: entry.tenantId,
      userId: entry.userId ?? null,
      action: sanitizeAuditText(entry.action),
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      impersonationId: impersonationContext.getStore()?.impersonationId ?? null,
    };
    try {
      await this.admin.auditLog.create({
        data: {
          ...base,
          changes: (sanitizeAuditValue(entry.changes) ?? {}) as Prisma.InputJsonValue,
          ipAddress: entry.ipAddress && isIP(entry.ipAddress) ? entry.ipAddress : null,
          userAgent: entry.userAgent ? sanitizeAuditText(entry.userAgent) : null,
        },
      });
    } catch (err) {
      this.logger.error(
        `Fallo al escribir audit log "${entry.action}" para tenant ${entry.tenantId}`,
        err instanceof Error ? err.stack : String(err),
      );
      // Mejor una entrada sin detalle que ninguna.
      await this.admin.auditLog
        .create({ data: { ...base, changes: { ...AUDIT_DETAIL_LOST } } })
        .catch((retryErr: unknown) => {
          this.logger.error(
            `Tampoco se pudo guardar sin detalle "${entry.action}": ${(retryErr as Error).message}`,
          );
        });
    }
  }
}
