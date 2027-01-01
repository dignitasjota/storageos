import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { AccessCredentialsService } from './access-credentials.service';
import { AccessDevicesService } from './access-devices.service';
import { AccessIntegrationsService } from './access-integrations.service';
import { GatewayMaintenanceService } from './gateway/gateway-maintenance.service';
import { GatewayWatchService } from './gateway/gateway-watch.service';

/**
 * Repaso de las credenciales: marca lo caducado o gastado (el gateway lo
 * saca de las puertas) y retira lo que le quede a quien ya no tiene contratos.
 */
@Injectable()
export class AccessSweepCron {
  private readonly logger = new Logger(AccessSweepCron.name);

  constructor(
    private readonly credentials: AccessCredentialsService,
    private readonly devices: AccessDevicesService,
    private readonly gateways: GatewayWatchService,
    private readonly maintenance: GatewayMaintenanceService,
    private readonly integrations: AccessIntegrationsService,
  ) {}

  @Cron('*/15 * * * *', { name: 'access.sweep' })
  async run(): Promise<void> {
    const { expired, revoked } = await this.credentials.sweep();
    if (expired + revoked > 0) {
      this.logger.log(`[access] ${expired} caducadas, ${revoked} revocadas de ex-inquilinos`);
    }
    await this.integrations.reconcile();
  }

  @Cron('*/10 * * * *', { name: 'access.device-health' })
  async health(): Promise<void> {
    await this.devices.checkAll();
  }

  /** Gateways que han dejado de hablar con TrasterOS. */
  @Cron('*/5 * * * *', { name: 'access.gateway-health' })
  async gatewayHealth(): Promise<void> {
    const notified = await this.gateways.checkOffline();
    if (notified > 0) this.logger.warn(`[access] ${notified} gateways sin conexión`);
  }

  /** Mantenimientos vencidos (se cierran) y los que no levantan el túnel (aviso). */
  @Cron('* * * * *', { name: 'access.gateway-maintenance' })
  async gatewayMaintenance(): Promise<void> {
    const { expired, notReady } = await this.maintenance.sweep();
    if (expired + notReady > 0) {
      this.logger.log(`[access] mantenimiento: ${expired} vencidos, ${notReady} sin túnel`);
    }
  }
}
