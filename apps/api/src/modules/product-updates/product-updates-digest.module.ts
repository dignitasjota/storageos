import { Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';

import {
  ProductUpdateImagesCleanupCron,
  ProductUpdateImagesCleanupService,
} from './product-update-images.cleanup';
import { ProductUpdatesDigestCron } from './product-updates-digest.cron';
import { ProductUpdatesDigestService } from './product-updates-digest.service';

/**
 * Resumen mensual de «Novedades» por correo y limpieza de las capturas sin
 * guardar. Módulo aparte y ligero para que el worker lo cargue; los crons
 * solo se montan donde corren los workers.
 */
@Module({
  providers: [
    ProductUpdatesDigestService,
    ProductUpdateImagesCleanupService,
    ...(WORKERS_ENABLED_IN_API ? [ProductUpdatesDigestCron, ProductUpdateImagesCleanupCron] : []),
  ],
  exports: [ProductUpdatesDigestService, ProductUpdateImagesCleanupService],
})
export class ProductUpdatesDigestModule {}
