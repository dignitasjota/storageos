import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../../database/prisma-admin.service';
import { AccessAlertsService } from '../access-alerts.service';

import type { GatewayIdentity } from './gateway.guard';

/** Sin hablar con TrasterOS este tiempo, el gateway se da por caído y se avisa. */
export const GATEWAY_WATCH_OFFLINE_MINUTES = 10;
/** Por debajo, se avisa de que queda poco espacio; por encima de OK, se olvida el aviso. */
export const GATEWAY_DISK_LOW_MB = 500;
export const GATEWAY_DISK_OK_MB = 1000;

/**
 * Vigila los gateways: avisa al super admin y al negocio cuando uno deja de hablar con
 * TrasterOS (una vez por episodio) y cuando vuelve. Los avisos del negocio respetan su
 * interruptor de «puerta sin conexión».
 */
@Injectable()
export class GatewayWatchService {
  private readonly logger = new Logger(GatewayWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly alerts: AccessAlertsService,
  ) {}

  async superAdmin(msg: { type: string; title: string; body: string; link: string }) {
    try {
      await this.admin.superAdminNotification.create({ data: msg });
    } catch (err) {
      this.logger.warn(`aviso ${msg.type} no guardado: ${String(err)}`);
    }
  }

  /** Repaso: los que llevan un rato sin hablar, se avisan una vez. */
  async checkOffline(now = new Date()): Promise<number> {
    const limit = new Date(now.getTime() - GATEWAY_WATCH_OFFLINE_MINUTES * 60_000);
    const down = await this.admin.gateway.findMany({
      where: {
        publicKey: { not: null },
        lastSeenAt: { lt: limit },
        offlineNotifiedAt: null,
        tenant: { deletedAt: null },
        facility: { deletedAt: null },
      },
      select: {
        id: true,
        tenantId: true,
        facilityId: true,
        name: true,
        lastSeenAt: true,
        tenant: { select: { name: true } },
      },
    });
    let notified = 0;
    for (const g of down) {
      const claimed = await this.admin.gateway.updateMany({
        where: { id: g.id, offlineNotifiedAt: null },
        data: { offlineNotifiedAt: now },
      });
      if (claimed.count === 0) continue;
      notified += 1;
      await this.superAdmin({
        type: 'gateway.offline',
        title: `${g.name} (${g.tenant.name}) no conecta`,
        body: `Sin noticias desde hace más de ${GATEWAY_WATCH_OFFLINE_MINUTES} minutos. Las puertas siguen abriendo con los códigos que ya tienen, pero no reciben cambios.`,
        link: `/admin/tenants/${g.tenantId}?tab=gateways`,
      });
      await this.alerts.notify(g.tenantId, 'deviceOffline', `gateway:${g.id}:${now.getTime()}`, {
        type: 'access.gateway_offline',
        title: `El gateway de ${g.name} no conecta`,
        body:
          'Las puertas siguen abriendo con los códigos que ya tienen, pero los códigos nuevos, ' +
          'los cortes y las aperturas a distancia no llegan hasta que vuelva. Comprueba que ' +
          'el equipo tiene corriente e internet.',
        link: '/access/devices',
        facilityId: g.facilityId,
      });
    }
    return notified;
  }

  /** Vuelve a hablar tras un aviso: se cuenta a los dos. */
  async backOnline(gw: GatewayIdentity, name: string): Promise<void> {
    await this.superAdmin({
      type: 'gateway.back_online',
      title: `${name} vuelve a conectar`,
      body: 'Recibe otra vez los cambios de los códigos.',
      link: `/admin/tenants/${gw.tenantId}?tab=gateways`,
    });
    await this.alerts.notify(gw.tenantId, 'deviceOffline', `gateway-back:${gw.id}`, {
      type: 'access.gateway_back',
      title: `El gateway de ${name} vuelve a conectar`,
      body: 'Las puertas reciben otra vez los cambios.',
      link: '/access/devices',
      facilityId: gw.facilityId,
    });
  }
}
