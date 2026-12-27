import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { DataRetentionService } from './data-retention.service';
import { OrphanFilesService } from './orphan-files.service';

/**
 * Cron diario (04:00 UTC) de retención de datos. Aislado en su propia clase para
 * mantener `DataRetentionService` sin dependencia de `@nestjs/schedule` y poder
 * gatearlo con `WORKERS_ENABLED_IN_API` (corre en el worker en producción).
 */
@Injectable()
export class DataRetentionCron {
  private readonly logger = new Logger(DataRetentionCron.name);

  constructor(
    private readonly service: DataRetentionService,
    private readonly orphans: OrphanFilesService,
  ) {}

  @Cron('0 4 * * *', { name: 'data-retention.cleanup' })
  async dailyCleanup(): Promise<void> {
    try {
      await this.service.runCleanup();
      await this.service.cleanupExpiredFiles();
      await this.service.cleanupStaleInvitations();
      await this.service.cleanupOrphanAttachments();
      await this.service.cleanupOrphanPlatformMessageFiles();
      await this.service.cleanupDeletedFacilityImages();
      await this.service.cleanupCameraEvents();
      await this.service.cleanupAlertHistory();
      await this.service.anonymizeAbandonedBookings();
      // La última: si falla, el resto de la limpieza ya está hecha.
      await this.orphans.run();
    } catch (err) {
      this.logger.error(
        `data-retention cleanup falló: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }
  }
}
