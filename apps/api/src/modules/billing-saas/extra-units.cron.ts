import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { SaasAddonsService } from './saas-addons.service';
import { SepaMandateTiersService } from './sepa-mandate-tiers.service';

/**
 * Cada mañana, antes de preparar remesas y cobros: pone al día los trasteros de
 * más de todas las cuentas por trastero y el tramo de domiciliaciones SEPA (con Stripe, es lo que cobra la próxima
 * factura; la remesa SEPA y Redsys los vuelven a contar justo antes de cobrar).
 * Corre en el API (ligero) y se reserva para que con varias réplicas no se repita.
 */
@Injectable()
export class ExtraUnitsCron {
  private readonly logger = new Logger(ExtraUnitsCron.name);

  constructor(
    private readonly addons: SaasAddonsService,
    private readonly admin: PrismaAdminService,
    private readonly sepaTiers: SepaMandateTiersService,
  ) {}

  @Cron('15 6 * * *', { name: 'extra-units.daily', timeZone: 'Europe/Madrid' })
  async daily(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'extra-units.daily'))) return;
      const changed = await this.addons.syncAllExtraUnits();
      if (changed) this.logger.log(`[basic] trasteros de más fijados en ${changed} cuentas`);
      // Tramos de la domiciliación SEPA (clientes domiciliados) y su aviso al 90 %.
      const sepa = await this.sepaTiers.syncAll();
      if (sepa) this.logger.log(`[sepa] tramo de domiciliaciones puesto al día en ${sepa} cuentas`);
      // Extras cancelados cuya deuda ya se pagó (p. ej. por cuotas): fuera.
      const purged = await this.addons.purgeSettledCancelledAddons();
      if (purged) this.logger.log(`[extras] ${purged} extras cancelados ya pagados, quitados`);
      // Bajas programadas al final del mes pagado que ya han llegado.
      const ended = await this.addons.applyScheduledCancellations();
      if (ended) this.logger.log(`[extras] ${ended} extras dados de baja al acabar su mes`);
    } catch (err) {
      this.logger.error(`[basic] trasteros de más: ${String(err)}`);
    }
  }
}
