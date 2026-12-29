import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { permissionsForRole, type Permission } from '@storageos/shared';

import { formatEur } from '../../common/format';
import {
  type BookingCreatedPayload,
  DOMAIN_EVENTS,
  type DomainEventPayload,
  type MoveOutCancelledPayload,
  type PaymentOverpaidPayload,
  type StaffNoticePayload,
} from '../automations/domain-events';
import { PrismaService } from '../database/prisma.service';
import { PushService } from '../push/push.service';
import {
  TelegramDispatchService,
  type TelegramAudience,
} from '../telegram/telegram-dispatch.service';

import type { Prisma } from '@storageos/database';
import type { NotificationListDto } from '@storageos/shared';

/** Lee `scope.<a>.<b>` como string si existe. */
function nested(scope: Record<string, unknown>, a: string, b: string): string | undefined {
  const obj = scope[a];
  if (obj && typeof obj === 'object') {
    const v = (obj as Record<string, unknown>)[b];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly telegram: TelegramDispatchService,
  ) {}

  /**
   * Crea una notificación del panel. `facilityId` (o, si no se sabe, el
   * contrato / factura / trastero del que se deduce) la limita a quien tiene
   * ese local; sin local, la ve toda la empresa.
   */
  async create(
    tenantId: string,
    input: {
      type: string;
      title: string;
      body?: string;
      link?: string;
      facilityId?: string | null;
      contractId?: string | null;
      invoiceId?: string | null;
      unitId?: string | null;
      /** Solo para esta persona (p. ej. a quien se asigna una tarea). */
      userId?: string | null;
      /** Solo la campana: lo ha hecho el propio equipo, no hace falta sonar. */
      bellOnly?: boolean;
    },
    telegramAudience: TelegramAudience = 'all',
  ): Promise<void> {
    const facilityId =
      input.facilityId ??
      (await this.facilityOf(tenantId, {
        contractId: input.contractId ?? null,
        invoiceId: input.invoiceId ?? null,
        unitId: input.unitId ?? null,
      }));
    await this.prisma.withTenant(
      (tx) =>
        tx.notification.create({
          data: {
            tenantId,
            type: input.type,
            title: input.title,
            body: input.body ?? null,
            link: input.link ?? null,
            facilityId,
            userId: input.userId ?? null,
          },
        }),
      tenantId,
    );
    // Las que piden actuar llegan también al móvil y a Telegram (sin esperar).
    if (input.bellOnly) return;
    this.telegram.dispatch(tenantId, { ...input, facilityId }, telegramAudience);
    void this.push
      .sendToStaff(tenantId, { ...input, facilityId })
      .catch((err) => this.logger.warn(`[push] equipo: ${(err as Error).message}`));
  }

  /**
   * Aviso de algo que depende de varios locales (un inquilino con trasteros en
   * más de uno): lo reciben quienes tienen alguno. Sin locales, toda la empresa.
   */
  async createForFacilities(
    tenantId: string,
    facilityIds: string[],
    input: { type: string; title: string; body?: string; link?: string },
  ): Promise<void> {
    if (facilityIds.length <= 1) {
      await this.create(tenantId, { ...input, facilityId: facilityIds[0] ?? null });
      return;
    }
    const users = await this.prisma.withTenant(
      (tx) =>
        tx.user.findMany({
          where: {
            isActive: true,
            OR: [
              { role: 'owner' },
              { facilities: { none: {} } },
              { facilities: { some: { facilityId: { in: facilityIds } } } },
            ],
          },
          select: { id: true },
        }),
      tenantId,
    );
    for (const user of users) {
      await this.create(tenantId, { ...input, userId: user.id }, 'people');
    }
    // Una copia por persona, pero una sola vez en el grupo de Telegram.
    if (users.length > 0) this.telegram.dispatch(tenantId, input, 'group');
  }

  /**
   * Aviso solo para quien tiene un permiso (p. ej. los del chat de la web, a
   * quien puede leer las conversaciones): uno por persona. Mismos permisos
   * efectivos que la sesión (rol a medida, salvo el propietario).
   */
  async createForPermission(
    tenantId: string,
    permission: Permission,
    input: {
      type: string;
      title: string;
      body?: string;
      link?: string;
      /** De un local: solo lo ve quien tiene ese local. */
      facilityId?: string | null;
    },
  ): Promise<void> {
    const users = await this.prisma.withTenant(
      (tx) =>
        tx.user.findMany({
          where: { isActive: true },
          select: {
            id: true,
            role: true,
            tenantRole: { select: { permissions: true } },
            facilities: { select: { facilityId: true } },
          },
        }),
      tenantId,
    );
    let recipients = 0;
    for (const u of users) {
      // De un local: no se le copia a quien no lo ve.
      if (
        input.facilityId &&
        u.role !== 'owner' &&
        u.facilities.length > 0 &&
        !u.facilities.some((f) => f.facilityId === input.facilityId)
      ) {
        continue;
      }
      const perms =
        u.role !== 'owner' && u.tenantRole
          ? (u.tenantRole.permissions as string[])
          : permissionsForRole(u.role);
      if (!perms.includes(permission)) continue;
      await this.create(tenantId, { ...input, userId: u.id }, 'people');
      recipients += 1;
    }
    if (recipients > 0) this.telegram.dispatch(tenantId, input, 'group');
  }

  /**
   * Para los avisos que se copian persona a persona desde fuera: el grupo de
   * Telegram del equipo lo recibe una sola vez.
   */
  announceToGroup(
    tenantId: string,
    input: { type: string; title: string; body?: string; link?: string },
  ): void {
    this.telegram.dispatch(tenantId, input, 'group');
  }

  /** Local de un contrato, factura o trastero (null si no se sabe). */
  private async facilityOf(
    tenantId: string,
    ref: { contractId: string | null; invoiceId: string | null; unitId: string | null },
  ): Promise<string | null> {
    return this.prisma.withTenant(async (tx) => {
      if (ref.unitId) {
        const u = await tx.unit.findFirst({
          where: { id: ref.unitId },
          select: { facilityId: true },
        });
        if (u) return u.facilityId;
      }
      if (ref.contractId) {
        const c = await tx.contract.findFirst({
          where: { id: ref.contractId },
          select: { unit: { select: { facilityId: true } } },
        });
        if (c) return c.unit.facilityId;
      }
      if (ref.invoiceId) {
        const i = await tx.invoice.findFirst({
          where: { id: ref.invoiceId },
          select: {
            facilityId: true,
            contract: { select: { unit: { select: { facilityId: true } } } },
            productSale: { select: { facilityId: true } },
          },
        });
        if (i) {
          return i.contract?.unit.facilityId ?? i.facilityId ?? i.productSale?.facilityId ?? null;
        }
      }
      return null;
    }, tenantId);
  }

  /** Lo que ve el usuario: las suyas, las de empresa y las de sus locales. */
  private visible(
    userId: string,
    facilityScope: string[] | null,
  ): { where: Prisma.NotificationWhereInput; unread: Prisma.NotificationWhereInput } {
    // Las de una persona solo las ve ella (aunque sean de otro local: si le ha
    // llegado al móvil, la tiene que ver aquí); el resto, según su local.
    const where: Prisma.NotificationWhereInput = {
      AND: [
        {
          OR: [
            { userId },
            {
              userId: null,
              ...(facilityScope
                ? { OR: [{ facilityId: null }, { facilityId: { in: facilityScope } }] }
                : {}),
            },
          ],
        },
      ],
    };
    return { where, unread: { ...where, reads: { none: { userId } } } };
  }

  async list(
    tenantId: string,
    viewer: { userId: string; facilityScope: string[] | null },
    limit = 20,
  ): Promise<NotificationListDto> {
    const { where, unread } = this.visible(viewer.userId, viewer.facilityScope);
    const [items, unreadCount] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.notification.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: limit,
            include: { reads: { where: { userId: viewer.userId }, select: { readAt: true } } },
          }),
          tx.notification.count({ where: unread }),
        ]),
      tenantId,
    );
    return {
      items: items.map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        body: n.body,
        link: n.link,
        readAt: n.reads[0]?.readAt.toISOString() ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
      unreadCount,
    };
  }

  async markRead(
    tenantId: string,
    viewer: { userId: string; facilityScope: string[] | null },
    id: string,
  ): Promise<void> {
    const { where } = this.visible(viewer.userId, viewer.facilityScope);
    await this.prisma.withTenant(async (tx) => {
      const n = await tx.notification.findFirst({ where: { ...where, id }, select: { id: true } });
      if (!n) return;
      await tx.notificationRead.createMany({
        data: [{ notificationId: id, userId: viewer.userId, tenantId }],
        skipDuplicates: true,
      });
    }, tenantId);
  }

  async markAllRead(
    tenantId: string,
    viewer: { userId: string; facilityScope: string[] | null },
  ): Promise<void> {
    const { unread } = this.visible(viewer.userId, viewer.facilityScope);
    await this.prisma.withTenant(async (tx) => {
      const pending = await tx.notification.findMany({ where: unread, select: { id: true } });
      if (pending.length === 0) return;
      await tx.notificationRead.createMany({
        data: pending.map((n) => ({ notificationId: n.id, userId: viewer.userId, tenantId })),
        skipDuplicates: true,
      });
    }, tenantId);
  }

  // --------------------------------------------------------------------------
  // Listeners de dominio → feed de actividad del tenant (best-effort).
  // --------------------------------------------------------------------------

  @OnEvent(DOMAIN_EVENTS.staff_notice, { async: true, promisify: true })
  async onStaffNotice({ tenantId, ...notice }: StaffNoticePayload): Promise<void> {
    await this.safe(tenantId, notice);
  }

  @OnEvent(DOMAIN_EVENTS.contract_signed, { async: true, promisify: true })
  async onContractSigned(p: DomainEventPayload): Promise<void> {
    const num = nested(p.scope, 'contract', 'number');
    const detail = [
      nested(p.scope, 'customer', 'displayName'),
      nested(p.scope, 'unit', 'code') ? `trastero ${nested(p.scope, 'unit', 'code')}` : undefined,
      nested(p.scope, 'facility', 'name'),
    ]
      .filter(Boolean)
      .join(' · ');
    await this.safe(p.tenantId, {
      type: 'contract.signed',
      title: num ? `Contrato firmado — ${num}` : 'Contrato firmado',
      ...(detail
        ? {
            body: p.scope.awaitingFirstPayment ? `${detail}. Falta el primer pago.` : detail,
          }
        : {}),
      link: `/contracts/${p.entityId}`,
      contractId: p.entityId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.lead_created, { async: true, promisify: true })
  async onLeadCreated(p: DomainEventPayload): Promise<void> {
    const name = nested(p.scope, 'lead', 'displayName');
    const lead = await this.prisma
      .withTenant(
        (tx) =>
          tx.lead.findFirst({ where: { id: p.entityId }, select: { preferredFacilityId: true } }),
        p.tenantId,
      )
      .catch(() => null);
    await this.safe(p.tenantId, {
      type: 'lead.created',
      title: name ? `Nuevo lead: ${name}` : 'Nuevo lead',
      link: `/leads?lead=${p.entityId}`,
      facilityId: lead?.preferredFacilityId ?? null,
      bellOnly: p.scope.createdByTeam === true,
    });
  }

  /** Una reserva online retiene el trastero 72 h: el equipo debe enterarse en el panel. */
  @OnEvent(DOMAIN_EVENTS.booking_created, { async: true, promisify: true })
  async onBookingCreated(p: BookingCreatedPayload): Promise<void> {
    // La de WhatsApp ya la avisa el asistente, con el nombre de quien reserva.
    if (p.channel === 'whatsapp') return;
    await this.safe(p.tenantId, {
      type: 'booking.created',
      title: 'Reserva online nueva',
      body: 'Pendiente de firma y pago; si no se completa en 72 h, el trastero se libera solo.',
      link: `/contracts/${p.contractId}`,
      contractId: p.contractId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.invoice_overdue, { async: true, promisify: true })
  async onInvoiceOverdue(p: DomainEventPayload): Promise<void> {
    const num = nested(p.scope, 'invoice', 'number');
    await this.safe(p.tenantId, {
      type: 'invoice.overdue',
      title: num ? `Factura vencida ${num}` : 'Factura vencida',
      link: `/invoices/${p.entityId}`,
      invoiceId: p.entityId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(p: DomainEventPayload): Promise<void> {
    const num = nested(p.scope, 'invoice', 'number');
    const detail = await this.invoiceDetail(p.tenantId, p.entityId);
    await this.safe(p.tenantId, {
      type: 'invoice.paid',
      title: num ? `Pago recibido — ${num}` : 'Pago recibido',
      ...(detail ? { body: detail } : {}),
      link: `/invoices/${p.entityId}`,
      invoiceId: p.entityId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.payment_overpaid, { async: true, promisify: true })
  async onPaymentOverpaid(p: PaymentOverpaidPayload): Promise<void> {
    await this.safe(p.tenantId, {
      type: 'payment.overpaid',
      title: p.invoiceVoided
        ? 'Cobro de una factura anulada — requiere revisión'
        : 'Cobro duplicado — requiere revisión',
      body: p.invoiceVoided
        ? `Se confirmó un cobro por pasarela (${p.gatewayPaymentId}) de una factura que ya estaba anulada: devuelve los ${p.excess.toFixed(2)} € desde la factura con «Devolver lo cobrado de más».`
        : `Se confirmó un cobro por pasarela (${p.gatewayPaymentId}) sobre una factura que ya estaba pagada por otra vía. Hay ${p.excess.toFixed(2)} € cobrados de más: devuélvelos desde la factura con «Devolver lo cobrado de más».`,
      link: `/invoices/${p.invoiceId}`,
      invoiceId: p.invoiceId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_ending_soon, { async: true, promisify: true })
  async onContractEndingSoon(p: DomainEventPayload): Promise<void> {
    const num = nested(p.scope, 'contract', 'number');
    const endDate = nested(p.scope, 'contract', 'endDate');
    await this.safe(p.tenantId, {
      type: 'contract.ending_soon',
      title: num ? `Contrato ${num} vence pronto` : 'Contrato vence pronto',
      ...(endDate ? { body: `Fecha de fin: ${endDate}` } : {}),
      link: `/contracts/${p.entityId}`,
      contractId: p.entityId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_move_out_requested, { async: true, promisify: true })
  async onMoveOutRequested(p: DomainEventPayload): Promise<void> {
    const num = nested(p.scope, 'contract', 'number');
    const endDate = nested(p.scope, 'contract', 'endDate');
    const who = nested(p.scope, 'customer', 'displayName');
    await this.safe(p.tenantId, {
      type: 'contract.move_out_requested',
      title: num ? `Baja solicitada — ${num}` : 'Baja solicitada por el inquilino',
      ...(endDate || who
        ? {
            body: `${who ? `${who} ` : ''}solicita la baja${endDate ? ` para el ${endDate}` : ''}.`,
          }
        : {}),
      link: `/contracts/${p.entityId}`,
      contractId: p.entityId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.contract_move_out_cancelled, { async: true, promisify: true })
  async onMoveOutCancelled(p: MoveOutCancelledPayload): Promise<void> {
    await this.safe(p.tenantId, {
      type: 'contract.move_out_cancelled',
      title: `Baja anulada — ${p.contractNumber}`,
      body:
        p.reason === 'retention_offer'
          ? `${p.customerName} ha aceptado la oferta y se queda: el contrato vuelve a estar activo.`
          : `${p.customerName} ha anulado su solicitud de baja: el contrato vuelve a estar activo.`,
      link: `/contracts/${p.contractId}`,
      contractId: p.contractId,
    });
  }

  @OnEvent(DOMAIN_EVENTS.incident_created, { async: true, promisify: true })
  async onIncidentCreated(p: DomainEventPayload): Promise<void> {
    const title = nested(p.scope, 'incident', 'title') ?? nested(p.scope, 'incident', 'subject');
    const incident = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findFirst({
          where: { id: p.entityId },
          select: { facilityId: true, unitId: true, contractId: true },
        }),
      p.tenantId,
    );
    await this.safe(p.tenantId, {
      facilityId: incident?.facilityId ?? null,
      unitId: incident?.unitId ?? null,
      contractId: incident?.contractId ?? null,
      type: 'incident.created',
      title: title ? `Nueva incidencia: ${title}` : 'Nueva incidencia',
      link: `/incidents?incident=${p.entityId}`,
    });
  }

  /** «Ana García · 60,50 €», para que el aviso se entienda sin abrir el panel. */
  private async invoiceDetail(tenantId: string, invoiceId: string): Promise<string | null> {
    try {
      const inv = await this.prisma.withTenant(
        (tx) =>
          tx.invoice.findFirst({
            where: { id: invoiceId },
            select: {
              total: true,
              customer: { select: { firstName: true, lastName: true, companyName: true } },
            },
          }),
        tenantId,
      );
      if (!inv) return null;
      const c = inv.customer;
      const name = c?.companyName || [c?.firstName, c?.lastName].filter(Boolean).join(' ');
      return [name, formatEur(Number(inv.total))].filter(Boolean).join(' · ');
    } catch {
      return null;
    }
  }

  private async safe(
    tenantId: string,
    input: Parameters<NotificationsService['create']>[1],
  ): Promise<void> {
    try {
      await this.create(tenantId, input);
    } catch (err) {
      this.logger.warn(
        `[notifications] no se pudo crear (${input.type}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
