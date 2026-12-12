import { Injectable } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import type { AdminSystemMaintenanceDto } from '@storageos/shared';

/**
 * Modo mantenimiento: mientras dura, la vigilancia del sistema no avisa. Caduca
 * solo; lo que siga mal cuando termine se avisa en la siguiente pasada. Vive en
 * la base de datos porque Redis puede reiniciarse con el despliegue.
 */
@Injectable()
export class SystemMaintenanceService {
  constructor(private readonly admin: PrismaAdminService) {}

  async state(now = new Date()): Promise<AdminSystemMaintenanceDto> {
    const row = await this.admin.systemMaintenance.findUnique({ where: { id: 1 } });
    const active = !!row && row.until.getTime() > now.getTime();
    return {
      active,
      startedAt: row?.startedAt.toISOString() ?? null,
      until: row?.until.toISOString() ?? null,
      startedBy: row?.startedBy ?? null,
      note: active ? (row?.note ?? null) : null,
    };
  }

  /** Empieza (o alarga) el mantenimiento desde ahora. */
  async start(
    superAdminId: string,
    minutes: number,
    note?: string,
  ): Promise<AdminSystemMaintenanceDto> {
    const who = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { fullName: true, email: true },
    });
    const now = new Date();
    const data = {
      startedAt: now,
      until: new Date(now.getTime() + minutes * 60_000),
      startedBy: who?.fullName || who?.email || null,
      note: note || null,
    };
    await this.admin.systemMaintenance.upsert({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
    return this.state(now);
  }

  async end(): Promise<AdminSystemMaintenanceDto> {
    const now = new Date();
    await this.admin.systemMaintenance.updateMany({
      where: { id: 1, until: { gt: now } },
      data: { until: now },
    });
    return this.state(now);
  }
}
