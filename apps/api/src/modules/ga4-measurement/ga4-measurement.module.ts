import { Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';

import { Ga4MeasurementCron } from './ga4-measurement.cron';
import { Ga4MeasurementService } from './ga4-measurement.service';
import { ga4MpClientProvider } from './ga4-mp.client';

/**
 * Conversiones a GA4 medidas en el servidor (Measurement Protocol): primer
 * pago de una contratación de la web de un negocio y alta y verificación del
 * correo en trasteros.pro. En el API y en el worker (los pagos se confirman en
 * los dos); el reintento periódico, donde corren las tareas.
 */
@Module({
  providers: [
    ga4MpClientProvider,
    Ga4MeasurementService,
    ...(WORKERS_ENABLED_IN_API ? [Ga4MeasurementCron] : []),
  ],
  exports: [Ga4MeasurementService],
})
export class Ga4MeasurementModule {}
