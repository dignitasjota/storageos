import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { currentMonth } from '../../common/format';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { previousMonthWindow, ProductUpdatesDigestService } from './product-updates-digest.service';

/** Marca de «el resumen de este mes ya salió entero» en `cron_runs`. */
const DONE_PREFIX = 'product-updates-digest.done:';

/**
 * Resumen mensual de «Novedades» por correo: el día 2 de cada mes a las 9:00
 * (hora de Madrid) y, si ese día no terminó (worker parado, error a mitad), se
 * repite los días 3, 4 y 5 solo para quien aún no lo tenga. Corre en el
 * worker; `claimDailyCronRun` y la reserva por usuario y mes evitan envíos
 * dobles entre réplicas. Si falla, avisa al super admin.
 */
@Injectable()
export class ProductUpdatesDigestCron {
  private readonly logger = new Logger(ProductUpdatesDigestCron.name);

  constructor(
    private readonly digest: ProductUpdatesDigestService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('0 9 2-5 * *', { name: 'product-updates-digest.monthly', timeZone: 'Europe/Madrid' })
  async monthly(): Promise<void> {
    await this.run(new Date());
  }

  /** Lo que hace la tarea (público para las pruebas). */
  async run(now: Date): Promise<'skipped' | 'sent' | 'failed'> {
    const month = previousMonthWindow(now).key;
    const doneName = `${DONE_PREFIX}${month}`;
    try {
      // Del 3 al 5 solo si el del día 2 no terminó.
      const done = await this.admin.cronRun.findFirst({ where: { name: doneName } });
      if (done) return 'skipped';
      if (!(await claimDailyCronRun(this.admin, 'product-updates-digest.monthly'))) {
        return 'skipped';
      }
      const res = await this.digest.sendMonthly(now);
      await this.admin.cronRun
        .create({
          data: { name: doneName, runOn: new Date(`${currentMonth(now).key}-01T00:00:00Z`) },
        })
        .catch(() => undefined);
      if (res.sent > 0 || res.skipped > 0) {
        this.logger.log(
          `Resumen de novedades de ${res.month} (${res.updates}): ${res.sent} enviados, ${res.skipped} omitidos`,
        );
      }
      return 'sent';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Resumen de novedades falló: ${message}`);
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'product_updates_digest.failed',
            title: `El resumen mensual de novedades de ${month} no ha terminado`,
            body: `Se volverá a intentar mañana a las 9:00 (hasta el día 5) solo para quien aún no lo tenga. También puedes enviarlo desde Novedades → «Enviar el resumen ahora». Error: ${message.slice(0, 300)}`,
            link: '/admin/product-updates',
          },
        })
        .catch(() => undefined);
      return 'failed';
    }
  }
}
