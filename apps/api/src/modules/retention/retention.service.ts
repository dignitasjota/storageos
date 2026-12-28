import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type RetentionOffer } from '@storageos/database';
import { rentTax } from '@storageos/shared';

import { assertFacilityAllowed } from '../../common/facility-scope';
import { endDateAfterCancellingMoveOut } from '../../common/move-out';
import { afterId, sweep } from '../../common/sweep';
import { AuditService } from '../auth/audit.service';
import { DOMAIN_EVENTS } from '../automations/domain-events';
import { CommunicationsService } from '../communications/communications.service';
import { restoreSkippedRentIncreases } from '../contracts/restore-rent-increases';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import type { RequestMeta } from '../auth/auth.service';
import type { MoveOutCancelledPayload } from '../automations/domain-events';
import type {
  CreateRetentionOfferInput,
  PortalRetentionOfferDto,
  RetentionOfferDto,
  RetentionOfferStatus,
} from '@storageos/shared';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Descuento mensual (€) que aplica la oferta sobre una cuota dada. */
function discountAmountFor(
  discountType: string,
  discountValue: number,
  priceMonthly: number,
): number {
  const raw = discountType === 'percentage' ? (priceMonthly * discountValue) / 100 : discountValue;
  return Math.min(Math.round(raw * 100) / 100, priceMonthly);
}

/** Suma `months` meses a una fecha, ajustando el desbordamiento de fin de mes. */
function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  const day = d.getDate();
  d.setMonth(d.getMonth() + months);
  if (d.getDate() < day) d.setDate(0); // p. ej. 31 ene + 1 mes → 28/29 feb
  return d;
}

/** El descuento guardado antes de la oferta, si sigue vigente. */
function previousDiscount(
  saved: unknown,
  now: Date,
): { amount: number; reason: string | null; expiresAt: Date | null } | null {
  const s = saved as { amount?: number; reason?: string | null; expiresAt?: string | null } | null;
  if (!s?.amount) return null;
  const expiresAt = s.expiresAt ? new Date(s.expiresAt) : null;
  if (expiresAt && expiresAt <= now) return null;
  return { amount: s.amount, reason: s.reason ?? null, expiresAt };
}

@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly communications: CommunicationsService,
    private readonly eventBus: EventEmitter2,
  ) {}

  async createOffer(args: {
    tenantId: string;
    userId: string;
    contractId: string;
    input: CreateRetentionOfferInput;
    meta: RequestMeta;
    facilityScope?: string[] | null;
  }): Promise<RetentionOfferDto> {
    const { tenantId, input } = args;
    const created = await this.prisma.withTenant(async (tx) => {
      const contract = await tx.contract.findFirst({
        where: { id: args.contractId, tenantId, deletedAt: null },
        include: {
          customer: { select: { email: true } },
          unit: { select: { code: true, facilityId: true } },
        },
      });
      if (!contract) {
        throw new NotFoundException({
          code: 'contract_not_found',
          message: 'Contrato no encontrado',
        });
      }
      assertFacilityAllowed(args.facilityScope, contract.unit.facilityId);
      // La retención solo tiene sentido sobre una baja en curso.
      if (contract.status !== 'ending') {
        throw new BadRequestException({
          code: 'contract_not_ending',
          message: 'Solo puedes ofrecer retención sobre una baja en curso',
        });
      }
      const price = Number(contract.priceMonthly);
      const offered = discountAmountFor(input.discountType, input.discountValue, price);
      if (offered <= Number(contract.discountAmount)) {
        throw new BadRequestException({
          code: 'offer_not_better',
          message: `Ya tiene un descuento de ${Number(contract.discountAmount)} €: la oferta debe ser mayor`,
        });
      }
      const validUntil = new Date(Date.now() + (input.validDays ?? 7) * 86_400_000);
      const row = await tx.retentionOffer.create({
        data: {
          tenantId,
          contractId: args.contractId,
          customerId: contract.customerId,
          discountType: input.discountType,
          discountValue: input.discountValue,
          months: input.months,
          message: input.message?.trim() || null,
          status: 'pending',
          validUntil,
          createdByUserId: args.userId,
        },
      });
      return { row, email: contract.customer.email, unitCode: contract.unit.code };
    }, tenantId);

    // Aviso al inquilino (best-effort).
    if (created.email) {
      const desc =
        input.discountType === 'percentage'
          ? `${input.discountValue}% de descuento`
          : `${input.discountValue} € de descuento`;
      // Por el outbox: queda en Comunicaciones enlazada al contrato.
      await this.communications
        .enqueue({
          tenantId,
          channel: 'email',
          recipient: created.email,
          subject: 'Una oferta para que te quedes con nosotros',
          bodyHtml: `<p>Hemos visto que ibas a darte de baja del trastero <strong>${escapeHtml(
            created.unitCode,
          )}</strong>. Nos gustaría que te quedaras: te ofrecemos <strong>${desc}</strong> durante ${input.months} mes(es).</p><p>Entra en tu portal para aceptarla.</p>`,
          bodyText: `Te ofrecemos ${desc} durante ${input.months} mes(es) en el trastero ${created.unitCode} para que te quedes. Entra en tu portal para aceptarla.`,
          customerId: created.row.customerId,
          contractId: args.contractId,
          source: 'retention.offer',
        })
        .catch((err: unknown) =>
          this.logger.warn(`[retention] email falló: ${err instanceof Error ? err.message : err}`),
        );
    }

    await this.audit.write({
      tenantId,
      userId: args.userId,
      action: 'retention.offer_created',
      entityType: 'RetentionOffer',
      entityId: created.row.id,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(created.row);
  }

  async listForContract(
    tenantId: string,
    contractId: string,
    facilityScope?: string[] | null,
  ): Promise<RetentionOfferDto[]> {
    const rows = await this.prisma.withTenant(async (tx) => {
      const contract = await tx.contract.findFirst({
        where: { id: contractId, tenantId, deletedAt: null },
        select: { unit: { select: { facilityId: true } } },
      });
      if (!contract) {
        throw new NotFoundException({
          code: 'contract_not_found',
          message: 'Contrato no encontrado',
        });
      }
      assertFacilityAllowed(facilityScope, contract.unit.facilityId);
      return tx.retentionOffer.findMany({ where: { contractId }, orderBy: { createdAt: 'desc' } });
    }, tenantId);
    return rows.map((r) => this.toDto(r));
  }

  /** Ofertas pendientes y vigentes del inquilino (portal), con IVA. */
  async listForCustomer(tenantId: string, customerId: string): Promise<PortalRetentionOfferDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.retentionOffer.findMany({
          // Solo mientras la baja siga en curso.
          where: { customerId, status: 'pending', contract: { status: 'ending', deletedAt: null } },
          orderBy: { createdAt: 'desc' },
          include: {
            contract: {
              select: {
                priceMonthly: true,
                discountAmount: true,
                unit: { select: { code: true, unitType: { select: { propertyKind: true } } } },
              },
            },
          },
        }),
      tenantId,
    );
    const now = Date.now();
    return rows
      .filter((r) => !r.validUntil || r.validUntil.getTime() >= now)
      .map((r) => {
        const price = Number(r.contract.priceMonthly);
        const current = Number(r.contract.discountAmount);
        const disc = Math.max(
          current,
          discountAmountFor(r.discountType, Number(r.discountValue), price),
        );
        const vat = rentTax(r.contract.unit.unitType?.propertyKind).taxRate;
        const withVat = (n: number) => Math.round(n * (100 + vat)) / 100;
        return {
          ...this.toDto(r),
          unitCode: r.contract.unit.code,
          currentPriceMonthly: withVat(price - current),
          discountedPriceMonthly: withVat(price - disc),
        };
      });
  }

  /** El inquilino acepta: revierte la baja y aplica el descuento a su cuota. */
  async acceptByCustomer(args: {
    tenantId: string;
    customerId: string;
    offerId: string;
  }): Promise<{ accepted: true }> {
    const cancelledMoveOut = await this.prisma.withTenant(async (tx) => {
      const offer = await tx.retentionOffer.findFirst({
        where: { id: args.offerId, customerId: args.customerId, status: 'pending' },
        include: {
          contract: {
            select: {
              id: true,
              status: true,
              priceMonthly: true,
              discountAmount: true,
              discountReason: true,
              discountExpiresAt: true,
              contractNumber: true,
              endDateBeforeEnding: true,
              customer: {
                select: { firstName: true, lastName: true, companyName: true, customerType: true },
              },
            },
          },
        },
      });
      if (!offer) {
        throw new NotFoundException({ code: 'offer_not_found', message: 'Oferta no encontrada' });
      }
      if (offer.validUntil && offer.validUntil.getTime() < Date.now()) {
        throw new BadRequestException({ code: 'offer_expired', message: 'La oferta ha caducado' });
      }
      // Con la baja ya hecha no hay nada que retener.
      if (offer.contract.status !== 'ending') {
        throw new BadRequestException({
          code: 'offer_not_applicable',
          message: 'Esta oferta ya no se puede aceptar',
        });
      }
      const previous = Number(offer.contract.discountAmount);
      // La oferta nunca le deja con menos descuento del que ya tenía.
      const disc = Math.max(
        previous,
        discountAmountFor(
          offer.discountType,
          Number(offer.discountValue),
          Number(offer.contract.priceMonthly),
        ),
      );
      // Revierte la baja (si seguía en curso) y aplica el descuento recurrente
      // durante `months` meses: `discountExpiresAt` marca cuándo revertirlo (lo
      // hace el cron); NULL sería descuento perpetuo (v1). Los descuentos de
      // promoción NO fijan este campo, así que el cron no los toca.
      await tx.contract.update({
        where: { id: offer.contractId },
        data: {
          status: 'active',
          endDate: endDateAfterCancellingMoveOut(offer.contract.endDateBeforeEnding),
          endDateBeforeEnding: null,
          endingRequestedAt: null,
          noticeReceivedOn: null,
          discountAmount: disc,
          discountReason: `Retención: oferta ${offer.id}`,
          discountExpiresAt: addMonths(new Date(), Math.max(1, offer.months)),
          // Al caducar la oferta vuelve el descuento que tenía.
          ...(previous > 0
            ? {
                discountBeforeRetention: {
                  amount: previous,
                  reason: offer.contract.discountReason,
                  expiresAt: offer.contract.discountExpiresAt?.toISOString() ?? null,
                },
              }
            : {}),
        },
      });
      await restoreSkippedRentIncreases(tx, offer.contractId, Number(offer.contract.priceMonthly));
      await tx.contractEvent.create({
        data: {
          tenantId: args.tenantId,
          contractId: offer.contractId,
          eventType: 'resumed',
          payload: { channel: 'portal', reason: 'retention_offer_accepted', offerId: offer.id },
          createdByUserId: null,
        },
      });
      await tx.retentionOffer.update({
        where: { id: offer.id },
        data: { status: 'accepted', respondedAt: new Date() },
      });
      const c = offer.contract.customer;
      return {
        tenantId: args.tenantId,
        contractId: offer.contract.id,
        contractNumber: offer.contract.contractNumber,
        customerName:
          c.customerType === 'business'
            ? (c.companyName ?? 'Empresa')
            : [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente',
        reason: 'retention_offer',
      } satisfies MoveOutCancelledPayload;
    }, args.tenantId);
    // La baja quedó anulada: el equipo tiene que saberlo (deja de preparar el check-out).
    this.eventBus.emit(DOMAIN_EVENTS.contract_move_out_cancelled, cancelledMoveOut);
    return { accepted: true };
  }

  /**
   * Revierte los descuentos de retención cuyo periodo (`discountExpiresAt`) ya
   * venció: pone `discountAmount` a 0 y limpia el motivo/expiración → la próxima
   * factura recurrente sale a precio completo. Cross-tenant (para el cron).
   * Solo toca contratos con `discountExpiresAt` fijado: los de retención y los
   * de una promoción con duración (una promoción sin duración no lo lleva).
   */
  async revertExpiredDiscounts(): Promise<{ reverted: number }> {
    const now = new Date();
    let reverted = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'descuentos caducados',
        page: (after, take) =>
          this.admin.contract.findMany({
            where: {
              ...afterId(after),
              deletedAt: null,
              discountExpiresAt: { not: null, lte: now },
              discountAmount: { gt: 0 },
            },
            select: {
              id: true,
              tenantId: true,
              discountAmount: true,
              promotionId: true,
              discountBeforeRetention: true,
            },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (c) => {
        await this.prisma.withTenant(async (tx) => {
          // Re-check dentro de la tx (evita revertir dos veces si dos réplicas del
          // cron corren a la vez): solo si sigue con descuento y expirado.
          const fresh = await tx.contract.findFirst({
            where: {
              id: c.id,
              discountExpiresAt: { not: null, lte: now },
              discountAmount: { gt: 0 },
            },
            select: { id: true, discountAmount: true },
          });
          if (!fresh) return;
          const before = previousDiscount(c.discountBeforeRetention, now);
          await tx.contract.update({
            where: { id: c.id },
            data: {
              discountAmount: before?.amount ?? 0,
              discountReason: before?.reason ?? null,
              discountExpiresAt: before?.expiresAt ?? null,
              discountBeforeRetention: Prisma.DbNull,
            },
          });
          await tx.contractEvent.create({
            data: {
              tenantId: c.tenantId,
              contractId: c.id,
              eventType: 'price_changed',
              payload: {
                // También caducan así las promociones con duración.
                reason: c.promotionId ? 'promotion_discount_expired' : 'retention_discount_expired',
                previousDiscount: Number(fresh.discountAmount),
              },
              createdByUserId: null,
            },
          });
          reverted += 1;
        }, c.tenantId);
      },
    );
    return { reverted };
  }

  async declineByCustomer(args: {
    tenantId: string;
    customerId: string;
    offerId: string;
  }): Promise<{ declined: true }> {
    await this.prisma.withTenant(async (tx) => {
      const offer = await tx.retentionOffer.findFirst({
        where: { id: args.offerId, customerId: args.customerId, status: 'pending' },
      });
      if (!offer) {
        throw new NotFoundException({ code: 'offer_not_found', message: 'Oferta no encontrada' });
      }
      await tx.retentionOffer.update({
        where: { id: offer.id },
        data: { status: 'declined', respondedAt: new Date() },
      });
    }, args.tenantId);
    return { declined: true };
  }

  private toDto(r: RetentionOffer): RetentionOfferDto {
    return {
      id: r.id,
      contractId: r.contractId,
      customerId: r.customerId,
      discountType: r.discountType as 'percentage' | 'fixed',
      discountValue: Number(r.discountValue),
      months: r.months,
      message: r.message,
      status: r.status as RetentionOfferStatus,
      validUntil: r.validUntil?.toISOString() ?? null,
      respondedAt: r.respondedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  }
}
