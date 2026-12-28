import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { afterId, sweep } from '../../common/sweep';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PlatformInvoicesService } from './platform-invoices.service';

/**
 * Reparación de las facturas de suscripción, cada hora (en el API, como el
 * resto de tareas de la facturación del SaaS):
 * - vuelve a intentar los cobros que se quedaron sin factura (NIF que faltaba,
 *   certificado del negocio propio caducado, Holded caído…);
 * - genera los PDF que faltan (también los de las facturas emitidas mientras la
 *   subida fallaba: tras desplegar, se rellenan solos por tandas);
 * - remata las sustituciones que un corte dejó a medias (copia la rectificativa
 *   emitida, retira el borrador que no se emitió);
 * - reintenta los abonos pendientes.
 * Idempotente: cada cosa solo actúa sobre lo que sigue pendiente.
 */
@Injectable()
export class PlatformInvoicesRepairCron {
  private readonly logger = new Logger(PlatformInvoicesRepairCron.name);

  constructor(
    private readonly invoices: PlatformInvoicesService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('25 * * * *', { name: 'platform-invoices.repair' })
  async hourly(): Promise<void> {
    try {
      // Con varias réplicas del API, una por hora.
      const hour = new Date().getUTCHours();
      if (!(await claimDailyCronRun(this.admin, `platform-invoices.repair:${hour}`))) return;
      await this.run();
    } catch (err) {
      this.logger.error(`Reparación de facturas de suscripción: ${(err as Error).message}`);
    }
  }

  /** Una pasada (la usa también la prueba). */
  async run(): Promise<{ issued: number; copies: number; pdfs: number; credits: number }> {
    const issued = await this.invoices.retryFailedInvoicing({ limit: 20 });
    // Antes que los abonos: un abono va a la factura que vale.
    const copies = await this.invoices.repairOwnTenantRectifications();
    const pdfs = (await this.invoices.generateMissingPdfs(20)).generated;
    let credits = 0;

    await sweep(
      {
        logger: this.logger,
        task: 'abonos de suscripciones',
        maxMs: 20 * 60_000,
        page: (after, take) =>
          this.admin.platformInvoice.findMany({
            where: {
              ...afterId(after),
              creditPendingAmount: { gt: 0 },
              creditFailedAt: { lt: new Date(Date.now() - 60 * 60_000) },
            },
            select: { id: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (p) => {
        try {
          await this.invoices.retryPendingCredit(p.id);
          credits += 1;
        } catch {
          // El motivo queda en la factura; se vuelve a intentar dentro de una hora.
        }
      },
    );
    if (issued + copies + pdfs + credits > 0) {
      this.logger.log(
        `Facturas de suscripción reparadas: ${issued} emitidas, ${copies} copiadas, ${pdfs} PDF, ${credits} abonos`,
      );
    }
    return { issued, copies, pdfs, credits };
  }
}
