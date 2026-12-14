import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import { assertFacilityAllowed } from '../../common/facility-scope';
import {
  pendingAccessRevocations,
  syncRowShouldExist,
} from '../../common/pending-access-revocation';
import { AuditService } from '../auth/audit.service';
import { PrismaService } from '../database/prisma.service';

import { DahuaSyncService } from './dahua-sync.service';

import type { RequestMeta } from '../auth/auth.service';
import type { PendingAccessRevocationDto } from '@storageos/shared';

/**
 * Accesos que no se pudieron quitar de un terminal (sin conexión) y que impiden
 * volver a alquilar el trastero: verlos, reintentarlo ya o marcarlos como
 * quitados a mano en el propio terminal.
 */
@Injectable()
export class AccessRevocationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: DahuaSyncService,
    private readonly audit: AuditService,
  ) {}

  list(
    tenantId: string,
    filter: { unitId?: string | undefined; facilityId?: string | undefined },
    facilityScope: string[] | null,
  ): Promise<PendingAccessRevocationDto[]> {
    return this.prisma.withTenant(
      (tx) =>
        pendingAccessRevocations(tx, {
          tenantId,
          unitId: filter.unitId,
          facilityId: filter.facilityId,
          facilityIds: facilityScope,
        }),
      tenantId,
    );
  }

  /** La fila, comprobando el alcance de quien actúa y que siga pendiente. */
  private async pendingRow(tenantId: string, syncId: string, facilityScope: string[] | null) {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredentialSync.findFirst({
          where: { id: syncId },
          select: {
            id: true,
            deviceId: true,
            credentialId: true,
            hardwareRef: true,
            device: { select: { facilityId: true, unitId: true, isActive: true } },
            credential: {
              select: { status: true, allowedFacilityIds: true, allowedUnitIds: true },
            },
          },
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'revocation_not_found',
        message: 'Ese acceso ya no está pendiente de quitar del terminal',
      });
    }
    assertFacilityAllowed(facilityScope, row.device.facilityId);
    if (!row.hardwareRef || syncRowShouldExist(row.credential, row.device)) {
      throw new BadRequestException({
        code: 'revocation_not_pending',
        message: 'Ese acceso sigue siendo válido: no hay nada que quitar del terminal',
      });
    }
    return row;
  }

  /** Vuelve a intentar quitarlo ya, sin esperar al repaso de cada 15 minutos. */
  async retry(
    tenantId: string,
    syncId: string,
    facilityScope: string[] | null,
  ): Promise<{ removed: boolean }> {
    const row = await this.pendingRow(tenantId, syncId, facilityScope);
    await this.sync.retryCredentialRemoval(tenantId, row.credentialId, row.credential.status);
    return { removed: !(await this.sync.syncRowExists(tenantId, syncId)) };
  }

  /**
   * Quitado a mano en el terminal (o el terminal se ha cambiado): deja de
   * contar como pendiente. Queda en el registro de actividad con el motivo.
   */
  async resolve(args: {
    tenantId: string;
    userId: string;
    syncId: string;
    reason: string;
    facilityScope: string[] | null;
    meta: RequestMeta;
  }): Promise<void> {
    const row = await this.pendingRow(args.tenantId, args.syncId, args.facilityScope);
    await this.prisma.withTenant(
      (tx) => tx.accessCredentialSync.deleteMany({ where: { id: row.id } }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'access.revocation_marked_removed',
      entityType: 'AccessCredential',
      entityId: row.credentialId,
      changes: { deviceId: row.deviceId, reason: args.reason },
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }
}
