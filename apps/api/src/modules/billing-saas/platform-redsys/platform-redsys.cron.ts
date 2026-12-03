import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../../common/cron-claim';
import { PrismaAdminService } from '../../database/prisma-admin.service';

import { AUTO_CHARGE_TIMEZONE, PlatformRedsysService } from './platform-redsys.service';

/**
 * Cobro automático de las suscripciones con tarjeta guardada en el TPV de la
 * plataforma. A las 06:00 de España, antes del control de impagos de las
 * 08:00, para que un cobro que entra no llegue a marcar la suscripción como
 * pendiente (sin zona horaria, en verano coincidían). Sin gatear (ligero, como
 * el dunning del SaaS); con varias réplicas solo una lo ejecuta.
 */
@Injectable()
export class PlatformRedsysCron {
  private readonly logger = new Logger(PlatformRedsysCron.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly redsys: PlatformRedsysService,
  ) {}

  // La hora debe coincidir con `AUTO_CHARGE_CRON_HOUR` (el calendario la usa).
  @Cron('0 6 * * *', { name: 'platform-redsys.auto-charge', timeZone: AUTO_CHARGE_TIMEZONE })
  async daily(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'platform-redsys.auto-charge'))) return;
      const res = await this.redsys.runAutoCharges();
      if (res.charged || res.failed || res.errors) {
        this.logger.log(
          `Cobro automático Redsys: ${res.charged} cobrados, ${res.failed} rechazados, ${res.errors} con error`,
        );
      }
    } catch (err) {
      this.logger.error(`Cobro automático Redsys falló: ${(err as Error).message}`);
    }
  }

  /**
   * Cada hora: avisa de los cobros sin respuesta del banco pasadas 48 h y
   * vuelve a intentar registrar los cobrados que no se pudieron registrar
   * (nunca vuelve a cobrar). Cada aviso y registro se reserva por orden, así
   * que dos réplicas no lo repiten.
   */
  @Cron('25 * * * *', { name: 'platform-redsys.watch' })
  async hourly(): Promise<void> {
    try {
      const notified = await this.redsys.notifyUnanswered();
      const registered = await this.redsys.retryUnregistered();
      if (notified || registered) {
        this.logger.log(
          `TPV Redsys: ${notified} cobros sin respuesta avisados, ${registered} pagos registrados al reintentar`,
        );
      }
    } catch (err) {
      this.logger.error(`Revisión del TPV Redsys falló: ${(err as Error).message}`);
    }
  }
}
