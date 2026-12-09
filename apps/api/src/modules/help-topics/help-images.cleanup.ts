import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HELP_IMAGE_PREFIX } from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

/** Horas que se espera a que una imagen subida se guarde en su guía. */
const ORPHAN_IMAGE_HOURS = 24;

/**
 * Imágenes de guías subidas y nunca guardadas (se cerró el diálogo sin
 * guardar o se subió una que no era imagen): pasado un día nadie las va a
 * usar, solo ocupan espacio y siguen públicas en su dirección. Las de guías
 * sustituidas o restauradas ya se borran al guardar; esto recoge el resto.
 */
@Injectable()
export class HelpImagesCleanupService {
  private readonly logger = new Logger(HelpImagesCleanupService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
  ) {}

  async cleanupOrphans(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - ORPHAN_IMAGE_HOURS * 3_600_000);
    const keys = await this.files.listOlderThan('public', HELP_IMAGE_PREFIX, before);
    let removed = 0;
    for (let i = 0; i < keys.length; i += 500) {
      const batch = keys.slice(i, i + 500);
      const used = await this.admin.platformHelpTopic.findMany({
        where: { imageKey: { in: batch } },
        select: { imageKey: true },
      });
      const usedKeys = new Set(used.map((r) => r.imageKey));
      const orphans = batch.filter((k) => !usedKeys.has(k));
      if (orphans.length === 0) continue;
      await this.files.deleteObjects('public', orphans);
      removed += orphans.length;
    }
    if (removed > 0) this.logger.log(`Imágenes de guías sin guardar borradas: ${removed}`);
    return removed;
  }

  /** Búsquedas sin resultado ya atendidas (90 días) o que no se repiten (un año). */
  async cleanupMisses(now = new Date()): Promise<number> {
    const day = 86_400_000;
    const { count } = await this.admin.platformHelpMiss.deleteMany({
      where: {
        OR: [
          { resolvedAt: { lt: new Date(now.getTime() - 90 * day) } },
          { lastSeenAt: { lt: new Date(now.getTime() - 365 * day) } },
        ],
      },
    });
    return count;
  }
}

/** Una vez al día, en el worker (04:40 UTC). */
@Injectable()
export class HelpImagesCleanupCron {
  private readonly logger = new Logger(HelpImagesCleanupCron.name);

  constructor(private readonly service: HelpImagesCleanupService) {}

  @Cron('40 4 * * *', { name: 'help-topics.orphan-images' })
  async daily(): Promise<void> {
    try {
      await this.service.cleanupOrphans();
      await this.service.cleanupMisses();
    } catch (err) {
      this.logger.error(`Limpieza de imágenes de guías falló: ${(err as Error).message}`);
    }
  }
}
