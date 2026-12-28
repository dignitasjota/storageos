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
    // Cada paso por separado: uno que falla no deja sin hacer los demás (varios
    // cumplen un plazo legal). El de ficheros sueltos, el último.
    const steps: [string, () => Promise<unknown>][] = [
      ['registros', () => this.service.runCleanup()],
      ['ficheros caducados', () => this.service.cleanupExpiredFiles()],
      ['invitaciones', () => this.service.cleanupStaleInvitations()],
      ['adjuntos sin enviar', () => this.service.cleanupOrphanAttachments()],
      ['adjuntos del correo directo', () => this.service.cleanupOrphanPlatformMessageFiles()],
      ['fotos de locales borrados', () => this.service.cleanupDeletedFacilityImages()],
      ['eventos de cámara', () => this.service.cleanupCameraEvents()],
      ['historial de avisos', () => this.service.cleanupAlertHistory()],
      ['reservas sin firmar', () => this.service.anonymizeAbandonedBookings()],
      ['ficheros sueltos', () => this.orphans.run()],
    ];
    for (const [name, run] of steps) {
      try {
        await run();
      } catch (err) {
        this.logger.error(
          `data-retention (${name}) falló: ${(err as Error).message}`,
          (err as Error).stack,
        );
      }
    }
  }
}
