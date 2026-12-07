import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

/** Carpeta de las capturas de las novedades (bucket público). */
export const PRODUCT_UPDATE_IMAGE_PREFIX = 'platform/updates/';
/** Horas que se espera a que una captura subida se guarde en su novedad. */
const ORPHAN_IMAGE_HOURS = 24;

/**
 * Capturas de novedades subidas y nunca guardadas (se cerró el diálogo sin
 * guardar): pasado un día nadie las va a usar, solo ocupan espacio y siguen
 * públicas en su dirección. Las de novedades borradas o sustituidas ya se
 * borran al guardar; esto recoge el resto.
 */
@Injectable()
export class ProductUpdateImagesCleanupService {
  private readonly logger = new Logger(ProductUpdateImagesCleanupService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
  ) {}

  async cleanupOrphans(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - ORPHAN_IMAGE_HOURS * 3_600_000);
    const keys = await this.files.listOlderThan('public', PRODUCT_UPDATE_IMAGE_PREFIX, before);
    let removed = 0;
    for (let i = 0; i < keys.length; i += 500) {
      const batch = keys.slice(i, i + 500);
      const used = await this.admin.productUpdate.findMany({
        where: { imageKey: { in: batch } },
        select: { imageKey: true },
      });
      const usedKeys = new Set(used.map((r) => r.imageKey));
      const orphans = batch.filter((k) => !usedKeys.has(k));
      if (orphans.length === 0) continue;
      await this.files.deleteObjects('public', orphans);
      removed += orphans.length;
    }
    if (removed > 0) this.logger.log(`Capturas de novedades sin guardar borradas: ${removed}`);
    return removed;
  }
}

/** Una vez al día, en el worker (04:30 UTC, tras la limpieza general de datos). */
@Injectable()
export class ProductUpdateImagesCleanupCron {
  private readonly logger = new Logger(ProductUpdateImagesCleanupCron.name);

  constructor(private readonly service: ProductUpdateImagesCleanupService) {}

  @Cron('30 4 * * *', { name: 'product-updates.orphan-images' })
  async daily(): Promise<void> {
    try {
      await this.service.cleanupOrphans();
    } catch (err) {
      this.logger.error(`Limpieza de capturas de novedades falló: ${(err as Error).message}`);
    }
  }
}
