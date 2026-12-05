import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { CatalogPriceChangesService } from './catalog-price-changes.service';
import { SelfPlanChangeService } from './self-plan-change.service';

/**
 * Aplica cada día (00:40 de Madrid, antes de los cobros de la mañana) los
 * cambios de precio programados cuya fecha ha llegado, y manda los avisos que
 * faltaran; y las bajadas de plan que los tenants programaron para el final de
 * su periodo pagado (decisión M6). Ligera, sin BullMQ: corre en el API y se reserva una vez al día
 * entre réplicas.
 */
@Injectable()
export class CatalogPriceChangesCron {
  private readonly logger = new Logger(CatalogPriceChangesCron.name);

  constructor(
    private readonly changes: CatalogPriceChangesService,
    private readonly planChanges: SelfPlanChangeService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('40 0 * * *', { name: 'catalog-price-changes.daily', timeZone: 'Europe/Madrid' })
  async daily(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'catalog-price-changes.daily'))) return;
      const res = await this.changes.applyDue();
      if (res.changes > 0) {
        this.logger.log(
          `Cambios de precio: ${res.changes} aplicados (${res.applied} cuentas, ${res.skipped} saltadas, ${res.stripeFailed} con fallo en Stripe).`,
        );
      }
    } catch (err) {
      this.logger.error(`Cambios de precio: la tarea diaria falló: ${(err as Error).message}`);
    }
    try {
      const plans = await this.planChanges.applyDue();
      if (plans.applied + plans.cancelled > 0) {
        this.logger.log(
          `Cambios de plan programados: ${plans.applied} aplicados, ${plans.cancelled} anulados.`,
        );
      }
    } catch (err) {
      this.logger.error(`Cambios de plan programados: falló: ${(err as Error).message}`);
    }
  }
}
