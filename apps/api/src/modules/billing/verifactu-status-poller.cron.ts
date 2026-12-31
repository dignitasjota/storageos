import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { cronProblem } from '../../common/cron-run-context';
import { afterId, sweep } from '../../common/sweep';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PENDING_RECORD_WHERE, VerifactuDispatcher } from './verifactu-dispatcher.service';
import { VerifactuService } from './verifactu.service';

/**
 * Crons de Veri*Factu, cada 15 minutos:
 *   - `requeue`: vuelve a programar el envío de los emisores con registros
 *     atascados (ver `requeueStalled`).
 *   - `poll-orphans`: consulta a la AEAT las facturas con un registro
 *     `pending` que ya salió sin respuesta clara.
 *
 * Politica:
 *   - Solo consideramos pendientes con `aeat_sent_at` mas viejo de 5 min
 *     (para dar margen al envio normal antes de inundarlo con consultas).
 *   - Batch de 50 facturas por iteracion: si quedan mas pendientes, el
 *     siguiente tick las recoge.
 *   - Los errores por factura se loguean pero NO interrumpen al resto:
 *     queremos que un certificado expirado en el tenant A no bloquee al
 *     tenant B.
 *
 * Se registra solo cuando `WORKERS_ENABLED_IN_API=true` (igual que el
 * resto de Crons/Processors) para evitar que el cron corra dos veces en
 * produccion (API + worker).
 */
@Injectable()
export class VerifactuStatusPollerCron {
  private readonly logger = new Logger(VerifactuStatusPollerCron.name);

  /** No re-consultamos AEAT durante los primeros 5 min tras el ultimo envio. */
  private static readonly COOLDOWN_MS = 5 * 60_000;

  /** Registros por página, y lo que puede durar una vuelta (corre cada 15 minutos). */
  private static readonly BATCH_SIZE = 50;
  private static readonly MAX_MS = 10 * 60_000;

  constructor(
    private readonly verifactu: VerifactuService,
    private readonly admin: PrismaAdminService,
    private readonly dispatcher: VerifactuDispatcher,
  ) {}

  /**
   * Red de seguridad: vuelve a programar los emisores con registros por enviar
   * que llevan un rato quietos (un trabajo perdido, Redis reiniciado…). Respeta
   * la espera que pidió la AEAT y la del reintento tras un fallo, que como
   * mucho es de una hora (art. 16.4 de la Orden HAC/1177/2024).
   */
  @Cron('*/15 * * * *', { name: 'verifactu-status.requeue' })
  async requeueStalled(): Promise<void> {
    const cutoff = new Date(Date.now() - VerifactuStatusPollerCron.COOLDOWN_MS);
    const stalled = await this.admin.verifactuRecord.groupBy({
      by: ['tenantId', 'ownerId'],
      where: { ...PENDING_RECORD_WHERE, updatedAt: { lt: cutoff } },
    });
    for (const e of stalled) {
      try {
        await this.dispatcher.schedule(e.tenantId, e.ownerId);
      } catch (err) {
        cronProblem(
          this.logger,
          `[verifactu-status.requeue] no se pudo programar el envío del tenant ${e.tenantId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  @Cron('*/15 * * * *', { name: 'verifactu-status.poll-orphans' })
  async pollOrphans(): Promise<void> {
    const cutoff = new Date(Date.now() - VerifactuStatusPollerCron.COOLDOWN_MS);
    const asked = new Set<string>();

    await sweep(
      {
        logger: this.logger,
        task: 'facturas sin respuesta de la AEAT',
        maxMs: VerifactuStatusPollerCron.MAX_MS,
        batch: VerifactuStatusPollerCron.BATCH_SIZE,
        page: (after, take) =>
          this.admin.verifactuRecord.findMany({
            where: { ...afterId(after), status: 'pending', sentAt: { lt: cutoff } },
            select: { id: true, invoiceId: true, tenantId: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (rec) => {
        // Alta y anulación de la misma factura: se pregunta una vez.
        if (asked.has(rec.invoiceId)) return;
        asked.add(rec.invoiceId);
        try {
          await this.verifactu.refreshStatus(rec.invoiceId, rec.tenantId);
        } catch (err) {
          cronProblem(
            this.logger,
            `[verifactu-status.poll] error consultando invoice ${rec.invoiceId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      },
    );
  }
}
