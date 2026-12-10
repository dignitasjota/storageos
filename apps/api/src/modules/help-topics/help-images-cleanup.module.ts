import { Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';

import { HelpImagesCleanupCron, HelpImagesCleanupService } from './help-images.cleanup';

/**
 * Limpieza de las imágenes de guías que no se guardaron. Módulo aparte y
 * ligero para que el worker lo cargue sin el resto de las guías.
 */
@Module({
  providers: [HelpImagesCleanupService, ...(WORKERS_ENABLED_IN_API ? [HelpImagesCleanupCron] : [])],
  exports: [HelpImagesCleanupService],
})
export class HelpImagesCleanupModule {}
