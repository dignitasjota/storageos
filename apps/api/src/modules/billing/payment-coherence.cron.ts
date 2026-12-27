import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimAlert } from '../admin/alert-state';
import { PrismaAdminService } from '../database/prisma-admin.service';

/** No repite el mismo aviso hasta pasada una semana. */
const REPEAT_MINUTES = 7 * 24 * 60;

/**
 * Cada día comprueba que lo «pagado» de cada factura coincide con sus cobros
 * (`invoice_payment_mismatches()`) y, si no, avisa al super admin. Solo lee:
 * corregirlo es una decisión de una persona.
 */
@Injectable()
export class PaymentCoherenceCron {
  private readonly logger = new Logger(PaymentCoherenceCron.name);

  constructor(private readonly admin: PrismaAdminService) {}

  @Cron('30 5 * * *', { name: 'payments.coherence' })
  async run(): Promise<{ invoices: number; tenants: number }> {
    const [found] = await this.admin.$queryRaw<{ invoices: number; tenants: number }[]>`
      SELECT count(*)::int AS invoices, count(DISTINCT tenant_id)::int AS tenants
        FROM invoice_payment_mismatches()`;
    const result = { invoices: found?.invoices ?? 0, tenants: found?.tenants ?? 0 };
    if (result.invoices === 0) return result;

    this.logger.warn(
      `[payments] ${result.invoices} factura(s) de ${result.tenants} negocio(s) no cuadran con sus cobros`,
    );
    // Con otro recuento se avisa de nuevo sin esperar.
    const claimed = await claimAlert(
      this.admin,
      'payment_coherence',
      `${result.invoices}:${result.tenants}`,
      REPEAT_MINUTES,
    );
    if (claimed) {
      await this.admin.superAdminNotification.create({
        data: {
          type: 'billing.payment_mismatch',
          title: 'Hay facturas cuyo pagado no cuadra con sus cobros',
          body: `${result.invoices} factura(s) de ${result.tenants} negocio(s). Detalle: SELECT * FROM invoice_payment_mismatches();`,
        },
      });
    }
    return result;
  }
}
