import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { cronProblem } from '../../common/cron-run-context';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { ReviewsService } from './reviews.service';

function displayName(c: {
  customerType: string;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
}): string {
  if (c.customerType === 'business') return c.companyName ?? 'Empresa';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
}

/**
 * Auto-solicita la valoración (NPS) N días después de firmar el contrato,
 * para los tenants que lo han activado (`reviewsAutoRequest`). Idempotente:
 * solo contratos sin ninguna review asociada. Opt-in para no enviar emails
 * por sorpresa.
 *
 * Sub-bloque 14A.1: solo se registra cuando `ENABLE_WORKERS_IN_API=true`
 * (corre en el worker en producción).
 */
/** Días tras el plazo en los que aún se pide la valoración. */
const REVIEW_WINDOW_DAYS = 30;

@Injectable()
export class ReviewRequestCron {
  private readonly logger = new Logger(ReviewRequestCron.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly reviews: ReviewsService,
  ) {}

  @Cron('0 8 * * *', { name: 'reviews.auto-request' })
  async run(): Promise<{ requested: number }> {
    const now = new Date();
    const tenants = await this.admin.tenant.findMany({
      where: { reviewsAutoRequest: true, deletedAt: null },
      select: { id: true, name: true, reviewRequestDelayDays: true },
    });

    let requested = 0;
    for (const tenant of tenants) {
      const threshold = new Date(now.getTime() - tenant.reviewRequestDelayDays * 86_400_000);
      // Solo los firmados poco después del plazo: al activarlo (o con una cartera
      // importada, que conserva la fecha de alta) no se escribe de golpe a gente
      // que firmó hace años o que ya se fue.
      const windowStart = new Date(threshold.getTime() - REVIEW_WINDOW_DAYS * 86_400_000);
      const contracts = await this.admin.contract.findMany({
        where: {
          tenantId: tenant.id,
          deletedAt: null,
          status: { in: ['active', 'ending'] },
          // Reservas antes de la apertura: se cuenta desde el día que abrió el
          // local (no desde la firma, meses antes de poder usar el trastero).
          OR: [
            { preOpening: false, signedAt: { gte: windowStart, lte: threshold } },
            { preOpening: true, preOpeningStartedAt: { gte: windowStart, lte: threshold } },
          ],
          reviews: { none: {} },
        },
        include: {
          customer: {
            select: {
              firstName: true,
              lastName: true,
              companyName: true,
              customerType: true,
              email: true,
              phone: true,
              locale: true,
              deletedAt: true,
            },
          },
          unit: { select: { code: true, facility: { select: { name: true } } } },
        },
        take: 100,
        orderBy: { signedAt: 'asc' },
      });

      for (const c of contracts) {
        if (c.customer.deletedAt || !c.customer.email) continue;
        try {
          await this.reviews.createAndSend({
            tenantId: tenant.id,
            customerId: c.customerId,
            contractId: c.id,
            channel: 'email',
            source: 'reviews.auto',
            recipientEmail: c.customer.email,
            recipientPhone: c.customer.phone,
            tenantName: tenant.name,
            english: c.customer.locale === 'en',
            scope: {
              customerFirstName: c.customer.firstName ?? '',
              customerDisplayName: displayName(c.customer),
              contractNumber: c.contractNumber,
              unitCode: c.unit.code,
              facilityName: c.unit.facility.name,
            },
          });
          requested += 1;
        } catch (err) {
          cronProblem(
            this.logger,
            `[reviews] auto-request contrato ${c.id} falló: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
    }
    if (requested > 0) this.logger.log(`[reviews] auto-request: ${requested} solicitudes enviadas`);
    // Recordatorio a los 7 días y valoración anual (cada una con su interruptor).
    const yearly = await this.reviews
      .requestYearly(now)
      .catch(
        (err) => (cronProblem(this.logger, `[reviews] anual: ${String(err)}`), { requested: 0 }),
      );
    const reminders = await this.reviews
      .sendReminders(now)
      .catch(
        (err) => (
          cronProblem(this.logger, `[reviews] recordatorios: ${String(err)}`),
          { reminded: 0 }
        ),
      );
    if (yearly.requested > 0 || reminders.reminded > 0) {
      this.logger.log(
        `[reviews] anuales: ${yearly.requested} · recordatorios: ${reminders.reminded}`,
      );
    }
    return { requested };
  }
}
