import { Injectable, Logger } from '@nestjs/common';
import {
  renderAdminEmail,
  type GatewayMaintenanceOpenResultDto,
  type MaintenanceSshKeyDto,
  type OpenGatewayMaintenanceInput,
} from '@storageos/shared';

import { GatewayMaintenanceService } from '../access/gateway/gateway-maintenance.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';

const spainDateTime = (date: Date): string =>
  new Intl.DateTimeFormat('es-ES', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Madrid',
  }).format(date);

/**
 * Lo del panel admin alrededor del mantenimiento: la clave SSH de cada super admin y el
 * aviso a los propietarios del negocio cuando se abre una sesión (como al entrar en su
 * panel). El motivo es interno: no se envía.
 */
@Injectable()
export class AdminGatewayMaintenanceService {
  private readonly logger = new Logger(AdminGatewayMaintenanceService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly maintenance: GatewayMaintenanceService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
  ) {}

  async sshKey(superAdminId: string): Promise<MaintenanceSshKeyDto> {
    const row = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { sshPublicKey: true },
    });
    return { sshPublicKey: row?.sshPublicKey ?? null };
  }

  async setSshKey(superAdminId: string, key: string): Promise<MaintenanceSshKeyDto> {
    const value = key.trim() || null;
    await this.admin.superAdmin.update({
      where: { id: superAdminId },
      data: { sshPublicKey: value },
    });
    return { sshPublicKey: value };
  }

  async open(
    tenantId: string,
    gatewayId: string,
    superAdminId: string,
    input: OpenGatewayMaintenanceInput,
  ): Promise<GatewayMaintenanceOpenResultDto> {
    const { gatewayName, tenantName, ...result } = await this.maintenance.open({
      tenantId,
      gatewayId,
      superAdminId,
      reason: input.reason,
      durationMinutes: input.durationMinutes,
    });
    void this.notifyOwners({
      tenantId,
      tenantName,
      gatewayName,
      expiresAt: new Date(result.session.expiresAt),
    });
    return result;
  }

  private async notifyOwners(args: {
    tenantId: string;
    tenantName: string;
    gatewayName: string;
    expiresAt: Date;
  }): Promise<void> {
    try {
      const owners = await this.admin.user.findMany({
        where: { tenantId: args.tenantId, role: 'owner', isActive: true },
        select: { id: true, email: true },
      });
      const until = spainDateTime(args.expiresAt);
      const { html, text } = renderAdminEmail(
        [
          `El equipo de soporte de TrasterOS ha abierto un acceso de mantenimiento al gateway de accesos de ${args.gatewayName} (${args.tenantName}).`,
          `Es un acceso técnico al equipo, no a tu panel ni a los datos de tus inquilinos, y se cierra solo como muy tarde el ${until} (hora de España).`,
          'Las puertas siguen funcionando con normalidad mientras tanto.',
          'Si no esperabas este acceso, escríbenos desde Soporte en tu panel.',
        ].join('\n\n'),
      );
      for (const owner of owners) {
        await this.notifications
          .create(args.tenantId, {
            type: 'support.gateway_maintenance',
            title: `Soporte ha abierto un mantenimiento del gateway de ${args.gatewayName}`,
            body: `Acceso técnico al equipo, como muy tarde hasta el ${until}.`,
            link: '/access/devices',
            userId: owner.id,
            bellOnly: true,
          })
          .catch((err: Error) => this.logger.warn(`Aviso de mantenimiento: ${err.message}`));
        await this.email
          .sendRendered({
            to: owner.email,
            kind: 'admin_message',
            aboutTenantId: args.tenantId,
            subject: 'El soporte de TrasterOS ha abierto un mantenimiento de tu gateway',
            html,
            text,
          })
          .catch((err: Error) => this.logger.warn(`Aviso de mantenimiento: ${err.message}`));
      }
    } catch (err) {
      this.logger.warn(`Aviso de mantenimiento no enviado (${args.tenantId}): ${String(err)}`);
    }
  }
}
