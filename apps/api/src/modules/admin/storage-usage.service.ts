import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { madridMonthIndex, monthIndexDate } from '../../common/saas-metrics';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import { claimAlert } from './alert-state';

import type { Env } from '../../config/env.schema';

/** Un mismo negocio no vuelve a avisar en 30 días. */
const USAGE_ALERT_EVERY_MINUTES = 30 * 24 * 60;

/**
 * Mide el espacio que ocupa cada tenant en MinIO y lo guarda en
 * `tenant_storage_usage` (una fila por tenant) y en el histórico del mes en
 * curso (`tenant_storage_usage_history`, la última medición del mes queda como
 * la de su cierre). Lo dispara un cron diario y el botón «Medir ahora» del panel.
 */
@Injectable()
export class StorageUsageService {
  private readonly logger = new Logger(StorageUsageService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async measure(): Promise<{ tenants: number; bytes: number }> {
    const usage = await this.files.usageByTenant();
    const tenants = await this.admin.tenant.findMany({ select: { id: true, name: true } });
    const known = new Set(tenants.map((t) => t.id));
    const measuredAt = new Date();
    const month = monthIndexDate(madridMonthIndex(measuredAt));
    let total = 0;
    for (const t of tenants) {
      const u = usage.get(t.id) ?? { bytes: 0, objects: 0, byBucket: {} };
      total += u.bytes;
      await this.admin.tenantStorageUsage.upsert({
        where: { tenantId: t.id },
        create: {
          tenantId: t.id,
          bytes: BigInt(u.bytes),
          objects: u.objects,
          byBucket: u.byBucket,
          measuredAt,
        },
        update: { bytes: BigInt(u.bytes), objects: u.objects, byBucket: u.byBucket, measuredAt },
      });
      await this.admin.tenantStorageUsageHistory.upsert({
        where: { tenantId_month: { tenantId: t.id, month } },
        create: {
          tenantId: t.id,
          month,
          bytes: BigInt(u.bytes),
          objects: u.objects,
          byBucket: u.byBucket,
          measuredAt,
        },
        update: { bytes: BigInt(u.bytes), objects: u.objects, byBucket: u.byBucket, measuredAt },
      });
    }
    for (const t of tenants) await this.alertIfOver(t, usage.get(t.id)?.bytes ?? 0);
    const orphan = [...usage.keys()].filter((id) => !known.has(id)).length;
    if (orphan > 0) {
      this.logger.warn(`[storage] ${orphan} prefijo(s) de tenants que ya no existen`);
    }
    return { tenants: tenants.length, bytes: total };
  }

  private async alertIfOver(tenant: { id: string; name: string }, bytes: number): Promise<void> {
    const limitGb = this.config.get('STORAGE_ALERT_GB', { infer: true });
    const gb = bytes / 1024 ** 3;
    if (!limitGb || gb <= limitGb) return;
    if (!(await claimAlert(this.admin, 'storage_usage', tenant.id, USAGE_ALERT_EVERY_MINUTES))) {
      return;
    }
    await this.admin.superAdminNotification.create({
      data: {
        type: 'storage.tenant_usage',
        title: `${tenant.name} ocupa ${gb.toFixed(1)} GB de ficheros`,
        link: `/admin/tenants/${tenant.id}`,
      },
    });
  }
}
