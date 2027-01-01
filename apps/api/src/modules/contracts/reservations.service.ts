import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { CreateContractSchema, UNIT_STATUS_TEXT, rentTax } from '@storageos/shared';

import { assertFacilityAllowed, resolveFacilityFilter } from '../../common/facility-scope';
import { toCents } from '../../common/money';
import { isReservationOverlap } from '../../common/reservation-overlap';
import { describeUnitHold, releaseReservedUnit, unitHeldByOther } from '../../common/unit-holds';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type ReservationExpiringPayload,
  type StaffNoticePayload,
} from '../automations/domain-events';
import { InvoicesService } from '../billing/invoices.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import { ContractsService } from './contracts.service';

import type { RequestMeta } from '../auth/auth.service';
import type { DomainEventPayload, UnitAvailablePayload } from '../automations/domain-events';
import type { Prisma, Reservation, ReservationStatus } from '@storageos/database';
import type {
  CancelReservationInput,
  ContractDto,
  ConvertReservationInput,
  CreateReservationInput,
  HeldUnitDto,
  ReservationDto,
  ReservationSettingsDto,
  ReservationSignalPolicy,
  ReservationStatusValue,
  UpdateReservationInput,
  UpdateReservationSettingsInput,
} from '@storageos/shared';

type ReservationWithRelations = Reservation & {
  unit: {
    code: string;
    facilityId: string;
    basePriceMonthly: Prisma.Decimal;
    facility: { name: string; timezone: string };
  };
  customer: {
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
    customerType: 'individual' | 'business';
  } | null;
};

const RESERVATION_INCLUDE = {
  unit: {
    select: {
      code: true,
      facilityId: true,
      basePriceMonthly: true,
      facility: { select: { name: true, timezone: true } },
    },
  },
  customer: {
    select: { firstName: true, lastName: true, companyName: true, customerType: true },
  },
} satisfies Prisma.ReservationInclude;

/** El recordatorio sale cuando faltan dos días para que caduque. */
const REMINDER_WINDOW_MS = 2 * 86_400_000;
/** A una reserva recién creada no se le recuerda nada. */
const REMINDER_MIN_AGE_MS = 86_400_000;

/** Día de calendario de una fecha en la zona del local. */
function dayInZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);
}

interface ListFilters {
  unitId?: string;
  customerId?: string;
  status?: ReservationStatusValue;
  facilityId?: string;
  /** Permisos por local: si está, solo reservas de unidades de esos locales. */
  facilityScope?: string[] | null;
}

@Injectable()
export class ReservationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly contracts: ContractsService,
    private readonly eventBus: EventEmitter2,
    private readonly invoices: InvoicesService,
  ) {}

  private readonly logger = new Logger(ReservationsService.name);

  async list(tenantId: string, filters: ListFilters): Promise<ReservationDto[]> {
    const where: Prisma.ReservationWhereInput = {};
    if (filters.unitId) where.unitId = filters.unitId;
    if (filters.customerId) where.customerId = filters.customerId;
    if (filters.status) where.status = filters.status as ReservationStatus;
    const facFilter = resolveFacilityFilter(filters.facilityScope, filters.facilityId);
    if (facFilter === null) return []; // local pedido fuera del scope del usuario
    if (facFilter) where.unit = { facilityId: { in: facFilter } };
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.reservation.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }],
          include: RESERVATION_INCLUDE,
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async detail(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<ReservationDto> {
    return this.toDto(await this.findOrThrow(tenantId, id, facilityScope));
  }

  async getSettings(tenantId: string): Promise<ReservationSettingsDto> {
    const t = await this.admin.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        reservationSignalPolicy: true,
        waitlistHoldHours: true,
        waitlistStaleDays: true,
        portalUnitPaymentHours: true,
      },
    });
    return {
      signalPolicy: t.reservationSignalPolicy as ReservationSignalPolicy,
      waitlistHoldHours: t.waitlistHoldHours,
      waitlistStaleDays: t.waitlistStaleDays,
      portalUnitPaymentHours: t.portalUnitPaymentHours,
    };
  }

  async updateSettings(args: {
    tenantId: string;
    userId: string;
    input: UpdateReservationSettingsInput;
    meta: RequestMeta;
  }): Promise<ReservationSettingsDto> {
    const { signalPolicy, waitlistHoldHours, waitlistStaleDays, portalUnitPaymentHours } =
      args.input;
    await this.admin.tenant.update({
      where: { id: args.tenantId },
      data: {
        ...(signalPolicy ? { reservationSignalPolicy: signalPolicy } : {}),
        ...(waitlistHoldHours !== undefined ? { waitlistHoldHours } : {}),
        ...(waitlistStaleDays !== undefined ? { waitlistStaleDays } : {}),
        ...(portalUnitPaymentHours !== undefined ? { portalUnitPaymentHours } : {}),
      },
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'tenant.reservation_settings_changed',
      entityType: 'Tenant',
      entityId: args.tenantId,
      changes: args.input,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.getSettings(args.tenantId);
  }

  /** Trasteros reservados y quién los retiene, sea cual sea el motivo. */
  async heldUnits(
    tenantId: string,
    filters: { facilityId?: string; facilityScope?: string[] | null },
  ): Promise<HeldUnitDto[]> {
    const ids = resolveFacilityFilter(filters.facilityScope, filters.facilityId);
    if (ids === null) return [];
    return this.prisma.withTenant(async (tx) => {
      const units = await tx.unit.findMany({
        where: {
          status: 'reserved',
          facility: { deletedAt: null },
          ...(ids ? { facilityId: { in: ids } } : {}),
        },
        orderBy: [{ facilityId: 'asc' }, { code: 'asc' }],
        take: 500,
        include: {
          facility: { select: { name: true } },
          unitType: { select: { name: true } },
        },
      });
      const rows: HeldUnitDto[] = [];
      for (const u of units) {
        const hold = await describeUnitHold(tx, u.id);
        rows.push({
          unitId: u.id,
          unitCode: u.code,
          facilityId: u.facilityId,
          facilityName: u.facility.name,
          unitTypeName: u.unitType?.name ?? null,
          hold: hold ? { ...hold, until: hold.until?.toISOString() ?? null } : null,
        });
      }
      return rows;
    }, tenantId);
  }

  /** Prorrogar, cambiar de inquilino o anotar en una reserva viva. */
  async update(args: {
    tenantId: string;
    userId: string;
    reservationId: string;
    input: UpdateReservationInput;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<ReservationDto> {
    const { input } = args;
    const existing = await this.findOrThrow(args.tenantId, args.reservationId, args.facilityScope);
    if (existing.status !== 'pending' && existing.status !== 'confirmed') {
      throw new BadRequestException({
        code: 'reservation_not_active',
        message: 'Solo se cambia una reserva pendiente o confirmada',
      });
    }
    const data: Prisma.ReservationUncheckedUpdateManyInput = {};
    if (input.validUntil) {
      const until = new Date(input.validUntil);
      if (until.getTime() <= Date.now() || until <= existing.validFrom) {
        throw new BadRequestException({
          code: 'invalid_valid_until',
          message: 'La reserva tiene que durar hasta una fecha futura',
        });
      }
      data.validUntil = until;
      // Con fecha nueva vuelve a tocar recordatorio.
      data.reminderSentAt = null;
    }
    if (input.notes !== undefined) data.notes = input.notes?.trim() || null;
    if (input.customerId !== undefined && input.customerId !== existing.customerId) {
      if (existing.depositInvoiceId) {
        throw new ConflictException({
          code: 'reservation_has_signal',
          message: 'La señal ya está a nombre de este inquilino: cancela y crea otra reserva',
        });
      }
      if (!input.customerId && Number(existing.depositAmount) > 0) {
        throw new BadRequestException({
          code: 'customer_required',
          message: 'Para cobrar una señal, la reserva necesita un inquilino',
        });
      }
      data.customerId = input.customerId;
    }
    const updated = await this.prisma.withTenant(async (tx) => {
      if (data.customerId) {
        const customer = await tx.customer.findFirst({
          where: { id: data.customerId as string, deletedAt: null },
          select: { id: true },
        });
        if (!customer) {
          throw new NotFoundException({
            code: 'customer_not_found',
            message: 'Inquilino no encontrado',
          });
        }
      }
      try {
        await this.claimStatus(tx, args.reservationId, existing.status, data);
      } catch (err) {
        if (isReservationOverlap(err)) {
          throw new ConflictException({
            code: 'reservation_overlap',
            message: 'Ya existe una reserva activa que solapa con esas fechas',
          });
        }
        throw err;
      }
      return tx.reservation.findUniqueOrThrow({
        where: { id: args.reservationId },
        include: RESERVATION_INCLUDE,
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'reservation.updated',
      entityType: 'Reservation',
      entityId: args.reservationId,
      changes: { ...input },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  /** Avisa a quien tiene una reserva confirmada que caduca en dos días. Una vez. */
  async sendExpiryReminders(now = new Date()): Promise<number> {
    const rows = await this.admin.reservation.findMany({
      where: {
        status: 'confirmed',
        customerId: { not: null },
        reminderSentAt: null,
        validUntil: { gt: now, lte: new Date(now.getTime() + REMINDER_WINDOW_MS) },
        createdAt: { lte: new Date(now.getTime() - REMINDER_MIN_AGE_MS) },
        tenant: { status: { in: ['active', 'trial'] }, deletedAt: null },
      },
      select: { id: true, tenantId: true },
      take: 500,
    });
    let sent = 0;
    for (const r of rows) {
      const { count } = await this.admin.reservation.updateMany({
        where: { id: r.id, reminderSentAt: null },
        data: { reminderSentAt: now },
      });
      if (count === 0) continue;
      sent += 1;
      this.eventBus.emit(DOMAIN_EVENTS.reservation_expiring, {
        tenantId: r.tenantId,
        reservationId: r.id,
      } satisfies ReservationExpiringPayload);
    }
    return sent;
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateReservationInput;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<ReservationDto> {
    const validFrom = new Date(args.input.validFrom);
    const validUntil = new Date(args.input.validUntil);
    if (validUntil.getTime() <= Date.now()) {
      throw new BadRequestException({
        code: 'invalid_valid_until',
        message: 'La reserva tiene que durar hasta una fecha futura',
      });
    }
    if (args.input.depositAmount > 0 && !args.input.customerId) {
      throw new BadRequestException({
        code: 'customer_required',
        message: 'Para cobrar una señal, la reserva necesita un inquilino',
      });
    }

    const created = await this.prisma.withTenant(async (tx) => {
      // Mismo candado por trastero que la firma de contratos y la cesión: una
      // reserva y una cesión a la vez no se cuelan las dos.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text), hashtext(${args.input.unitId}::text))`;
      const unit = await tx.unit.findFirst({
        where: { id: args.input.unitId, facility: { deletedAt: null } },
      });
      if (!unit) {
        throw new NotFoundException({ code: 'unit_not_found', message: 'Trastero no encontrado' });
      }
      // Alcance por local: no se puede reservar una unidad de un local ajeno.
      assertFacilityAllowed(args.facilityScope, unit.facilityId);
      if (
        unit.status === 'occupied' ||
        unit.status === 'maintenance' ||
        unit.status === 'blocked' ||
        unit.status === 'ceded'
      ) {
        throw new ConflictException({
          code: 'unit_not_reservable',
          message: `Este trastero está ${UNIT_STATUS_TEXT[unit.status]}: no se puede reservar`,
        });
      }
      // Las reservas entre sí las separa la restricción de solape.
      if (
        await unitHeldByOther(tx, {
          unitId: unit.id,
          ignoreReservations: true,
          ...(args.input.customerId ? { customerId: args.input.customerId } : {}),
        })
      ) {
        throw this.unitHeld();
      }
      if (args.input.customerId) {
        const customer = await tx.customer.findFirst({
          where: { id: args.input.customerId, deletedAt: null },
        });
        if (!customer) {
          throw new NotFoundException({
            code: 'customer_not_found',
            message: 'Inquilino no encontrado',
          });
        }
      }
      // Reserva manual directa (desde la ficha del trastero): nace `confirmed`
      // y el trastero pasa a `reserved` en la misma transacción.
      const immediate = args.input.confirmImmediately === true;
      try {
        const row = await tx.reservation.create({
          data: {
            tenantId: args.tenantId,
            unitId: args.input.unitId,
            ...(args.input.customerId ? { customerId: args.input.customerId } : {}),
            status: immediate ? 'confirmed' : 'pending',
            validFrom,
            validUntil,
            depositAmount: args.input.depositAmount,
            notes: args.input.notes?.trim() || null,
          },
          include: RESERVATION_INCLUDE,
        });
        if (immediate && unit.status === 'available') {
          await this.reserveUnitInTx(
            tx,
            args.tenantId,
            unit.id,
            args.userId,
            `Reserva ${row.id} para un cliente`,
          );
        }
        return row;
      } catch (err) {
        if (isReservationOverlap(err)) {
          throw new ConflictException({
            code: 'reservation_overlap',
            message: 'Ya existe una reserva activa que solapa con este rango',
          });
        }
        throw err;
      }
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'reservation.created',
      entityType: 'Reservation',
      entityId: created.id,
      changes: {
        unitId: args.input.unitId,
        validFrom: validFrom.toISOString(),
        validUntil: validUntil.toISOString(),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    if (created.status === 'confirmed') {
      this.emitReservationConfirmed(args.tenantId, created);
      const withDeposit = await this.autoDepositInvoice(args.tenantId, args.userId, created.id);
      if (withDeposit) return withDeposit;
    }
    return this.toDto(created);
  }

  /** `reservation_confirmed` → automatizaciones (la plantilla «Reserva confirmada»). */
  private emitReservationConfirmed(
    tenantId: string,
    r: {
      id: string;
      customerId: string | null;
      validFrom: Date;
      validUntil: Date;
      unit: { code: string; facility: { name: string; timezone: string } };
    },
  ): void {
    if (!r.customerId) return;
    const payload: DomainEventPayload = {
      tenantId,
      entityType: 'reservation',
      entityId: r.id,
      customerId: r.customerId,
      recipientEmail: null,
      scope: {
        reservation: {
          validFrom: dayInZone(r.validFrom, r.unit.facility.timezone),
          validUntil: dayInZone(r.validUntil, r.unit.facility.timezone),
        },
        unit: { code: r.unit.code },
        facility: { name: r.unit.facility.name },
      },
    };
    this.eventBus.emit(DOMAIN_EVENTS.reservation_confirmed, payload);
  }

  async confirm(args: {
    tenantId: string;
    userId: string;
    reservationId: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<ReservationDto> {
    const existing = await this.findOrThrow(args.tenantId, args.reservationId, args.facilityScope);
    this.assertTransition(existing.status, 'confirmed');
    if (existing.validUntil.getTime() <= Date.now()) {
      throw new BadRequestException({
        code: 'reservation_expired',
        message: 'Esta reserva ya ha vencido: crea una nueva',
      });
    }

    const updated = await this.prisma.withTenant(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text), hashtext(${existing.unitId}::text))`;
      // Desde que se creó pudo alquilarse o quedar fuera de servicio.
      const current = await tx.unit.findUniqueOrThrow({ where: { id: existing.unitId } });
      if (
        current.status === 'occupied' ||
        current.status === 'maintenance' ||
        current.status === 'blocked' ||
        current.status === 'ceded'
      ) {
        throw new ConflictException({
          code: 'unit_not_reservable',
          message: `Este trastero está ${UNIT_STATUS_TEXT[current.status]}: no se puede confirmar la reserva`,
        });
      }
      if (
        await unitHeldByOther(tx, {
          unitId: existing.unitId,
          ignoreReservations: true,
          ...(existing.customerId ? { customerId: existing.customerId } : {}),
        })
      ) {
        throw this.unitHeld();
      }
      let row;
      try {
        // Reclamo: de dos confirmaciones a la vez solo una sigue adelante.
        await this.claimStatus(tx, args.reservationId, existing.status, { status: 'confirmed' });
        row = await tx.reservation.findUniqueOrThrow({
          where: { id: args.reservationId },
          include: RESERVATION_INCLUDE,
        });
      } catch (err) {
        // El EXCLUDE gist de `reservations_no_overlap_exclude` (pending/
        // confirmed) también se revalida en este UPDATE, no solo en el
        // INSERT de `create()` — por construcción no debería poder saltar
        // aquí (dos reservas pending/confirmed del mismo unit ya no pueden
        // solaparse desde que se crearon), pero si alguna vez lo hiciera
        // (p. ej. una fila creada por otra vía que sortee `create()`), que
        // dé el mismo 409 claro en vez de un 500 crudo.
        if (isReservationOverlap(err)) {
          throw new ConflictException({
            code: 'reservation_overlap',
            message: 'Ya existe una reserva activa que solapa con este rango',
          });
        }
        throw err;
      }
      // Marcar la unit como reserved si estaba available.
      const unit = await tx.unit.findUniqueOrThrow({ where: { id: existing.unitId } });
      if (unit.status === 'available') {
        await tx.unit.update({
          where: { id: unit.id },
          data: { status: 'reserved' },
        });
        await tx.unitStatusHistory.create({
          data: {
            tenantId: args.tenantId,
            unitId: unit.id,
            previousStatus: 'available',
            newStatus: 'reserved',
            changedByUserId: args.userId,
            reason: `Reserva ${row.id} confirmada`,
          },
        });
      }
      return row;
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'reservation.confirmed',
      entityType: 'Reservation',
      entityId: updated.id,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    this.emitReservationConfirmed(args.tenantId, updated);
    const withDeposit = await this.autoDepositInvoice(args.tenantId, args.userId, updated.id);
    return withDeposit ?? this.toDto(updated);
  }

  /** Señal al confirmar (best-effort: si no se puede, se emite a mano). */
  private async autoDepositInvoice(
    tenantId: string,
    userId: string | null,
    reservationId: string,
  ): Promise<ReservationDto | null> {
    try {
      const r = await this.prisma.withTenant(
        (tx) =>
          tx.reservation.findFirst({
            where: { id: reservationId },
            select: { depositAmount: true, customerId: true, depositInvoiceId: true },
          }),
        tenantId,
      );
      if (!r || Number(r.depositAmount) <= 0 || !r.customerId || r.depositInvoiceId) return null;
      return await this.issueDepositInvoice({ tenantId, userId, reservationId, meta: {} });
    } catch (err) {
      this.logger.warn(`Señal de la reserva ${reservationId} sin emitir: ${String(err)}`);
      const held = await this.admin.reservation
        .findFirst({ where: { id: reservationId, tenantId }, select: { unitId: true } })
        .catch(() => null);
      await this.eventBus
        .emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId,
          type: 'reservation.signal_not_issued',
          title: 'Señal sin facturar',
          body: 'No se ha podido emitir la factura de la señal de una reserva. Puedes volver a intentarlo desde Reservas.',
          link: '/reservations',
          unitId: held?.unitId ?? null,
        } satisfies StaffNoticePayload)
        .catch(() => undefined);
      return null;
    }
  }

  /**
   * Emite la factura de la señal de una reserva (lo que el cliente paga para
   * guardar el trastero). Al convertirla en contrato, lo cobrado se descuenta
   * de su primera factura. Idempotente: si ya tiene señal, la devuelve.
   */
  async issueDepositInvoice(args: {
    tenantId: string;
    userId: string | null;
    reservationId: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<ReservationDto> {
    const existing = await this.findOrThrow(args.tenantId, args.reservationId, args.facilityScope);
    if (existing.depositInvoiceId) {
      // Quedó en borrador por un fallo anterior: se termina de emitir. La que
      // espera al cobro se queda así.
      const invoice = await this.invoices.detail(args.tenantId, existing.depositInvoiceId);
      if (invoice.status === 'draft' && !invoice.issueOnPayment) {
        await this.invoices.issue({
          tenantId: args.tenantId,
          userId: args.userId,
          invoiceId: invoice.id,
          meta: args.meta,
        });
      }
      return this.detail(args.tenantId, args.reservationId);
    }
    if (existing.status !== 'pending' && existing.status !== 'confirmed') {
      throw new BadRequestException({
        code: 'reservation_not_active',
        message: 'Solo se cobra la señal de una reserva pendiente o confirmada',
      });
    }
    const amount = Number(existing.depositAmount);
    if (amount <= 0) {
      throw new BadRequestException({
        code: 'no_deposit',
        message: 'La reserva no tiene señal',
      });
    }
    if (!existing.customerId) {
      throw new BadRequestException({
        code: 'customer_required',
        message: 'La reserva no tiene inquilino: asígnale uno para facturar la señal',
      });
    }
    const unit = await this.prisma.withTenant(
      (tx) =>
        tx.unit.findUniqueOrThrow({
          where: { id: existing.unitId },
          select: {
            code: true,
            facilityId: true,
            unitType: { select: { propertyKind: true } },
          },
        }),
      args.tenantId,
    );
    const draft = await this.invoices.create({
      tenantId: args.tenantId,
      userId: args.userId,
      meta: args.meta,
      input: {
        invoiceType: 'F1',
        customerId: existing.customerId,
        // El local del trastero reservado.
        facilityId: unit.facilityId,
        items: [
          {
            description: `Señal de reserva — trastero ${unit.code} (se descuenta del alquiler)`,
            quantity: 1,
            unitPrice: amount,
            ...rentTax(unit.unitType?.propertyKind),
            relatedUnitId: existing.unitId,
          },
        ],
        verifactuMode: 'verifactu',
      },
      // Se emite (con su número) al cobrarse: si la reserva cae sin pagar, se
      // anula sin factura ni rectificativa.
      issueOnPayment: true,
    });
    const claimed = await this.prisma.withTenant(
      (tx) =>
        tx.reservation.updateMany({
          where: { id: args.reservationId, depositInvoiceId: null },
          data: { depositInvoiceId: draft.id },
        }),
      args.tenantId,
    );
    if (claimed.count === 0) {
      // Otra petición la emitió a la vez: se descarta este borrador.
      await this.invoices
        .cancel({
          tenantId: args.tenantId,
          userId: args.userId,
          invoiceId: draft.id,
          input: { reason: 'Señal duplicada' },
          meta: args.meta,
        })
        .catch(() => undefined);
      return this.detail(args.tenantId, args.reservationId);
    }
    // Se emitirá al cobrarse: lo que impediría emitirla (datos fiscales, NIF…)
    // se avisa ya, no cuando el cliente vaya a pagar.
    try {
      await this.invoices.assertCanIssue(args.tenantId, draft.id);
    } catch (err) {
      await this.prisma.withTenant(
        (tx) =>
          tx.reservation.updateMany({
            where: { id: args.reservationId, depositInvoiceId: draft.id },
            data: { depositInvoiceId: null },
          }),
        args.tenantId,
      );
      await this.invoices
        .cancel({
          tenantId: args.tenantId,
          userId: args.userId,
          invoiceId: draft.id,
          input: { reason: 'Señal sin emitir' },
          meta: args.meta,
        })
        .catch(() => undefined);
      throw err;
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'reservation.deposit_invoiced',
      entityType: 'Reservation',
      entityId: args.reservationId,
      changes: { invoiceId: draft.id, amount },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.detail(args.tenantId, args.reservationId);
  }

  /** Al cobrarse la factura de una señal, la reserva queda con la señal pagada. */
  @OnEvent(DOMAIN_EVENTS.invoice_paid, { async: true, promisify: true })
  async onInvoicePaid(p: DomainEventPayload): Promise<void> {
    if (p.entityType !== 'invoice') return;
    try {
      const reservation = await this.admin.reservation.findFirst({
        where: { tenantId: p.tenantId, depositInvoiceId: p.entityId, depositPaid: false },
        select: { id: true, convertedContractId: true },
      });
      if (!reservation) return;
      const claimed = await this.admin.reservation.updateMany({
        where: { id: reservation.id, depositPaid: false },
        data: { depositPaid: true },
      });
      // Reserva ya convertida: la señal se descuenta de la próxima factura.
      if (claimed.count === 0 || !reservation.convertedContractId) return;
      const invoice = await this.admin.invoice.findFirst({
        where: { id: p.entityId },
        select: { invoiceNumber: true, items: { select: { total: true, taxAmount: true } } },
      });
      const baseCents = (invoice?.items ?? []).reduce(
        (acc, it) => acc + toCents(Number(it.total) - Number(it.taxAmount)),
        0,
      );
      if (baseCents > 0) {
        await this.admin.contract.update({
          where: { id: reservation.convertedContractId },
          data: {
            pendingCreditAmount: { increment: baseCents / 100 },
            pendingCreditReason: `señal ${invoice?.invoiceNumber ?? ''}`.trim(),
          },
        });
      }
    } catch (err) {
      this.logger.warn(`Señal cobrada sin marcar (factura ${p.entityId}): ${String(err)}`);
    }
  }

  async cancel(args: {
    tenantId: string;
    userId: string;
    reservationId: string;
    facilityScope?: string[] | null;
    input: CancelReservationInput;
    meta: RequestMeta;
  }): Promise<ReservationDto> {
    const existing = await this.findOrThrow(args.tenantId, args.reservationId, args.facilityScope);
    this.assertTransition(existing.status, 'cancelled');
    let releasedUnit = false;
    const updated = await this.prisma.withTenant(async (tx) => {
      await this.claimStatus(tx, args.reservationId, existing.status, {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: args.input.reason?.trim() || null,
      });
      const row = await tx.reservation.findUniqueOrThrow({
        where: { id: args.reservationId },
        include: RESERVATION_INCLUDE,
      });
      if (existing.status === 'confirmed') {
        releasedUnit = await releaseReservedUnit(tx, {
          tenantId: args.tenantId,
          unitId: existing.unitId,
          userId: args.userId,
          reservationId: existing.id,
          reason: `Reserva ${row.id} cancelada`,
        });
      }
      return row;
    }, args.tenantId);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'reservation.cancelled',
      entityType: 'Reservation',
      entityId: updated.id,
      changes: { reason: args.input.reason ?? null },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    const keep =
      args.input.keepSignal ?? (await this.getSettings(args.tenantId)).signalPolicy === 'keep';
    await this.settleSignal(args.tenantId, args.userId, updated, 'Reserva cancelada', keep);
    if (releasedUnit) {
      this.eventBus.emit(DOMAIN_EVENTS.unit_available, {
        tenantId: args.tenantId,
        unitId: existing.unitId,
      } satisfies UnitAvailablePayload);
    }
    return this.toDto(updated);
  }

  /**
   * La reserva se cae con una señal facturada. Sin cobrar, la factura se anula
   * (si no, seguiría en impagos). Cobrada, según la política del negocio: se la
   * queda, o queda un abono en borrador para revisar, emitir y devolver a mano.
   * Best-effort.
   */
  private async settleSignal(
    tenantId: string,
    userId: string | null,
    r: { id: string; depositInvoiceId: string | null; unit: { code: string; facilityId: string } },
    reason: string,
    keep: boolean,
  ): Promise<void> {
    if (!r.depositInvoiceId) return;
    try {
      const invoice = await this.invoices.detail(tenantId, r.depositInvoiceId);
      if (invoice.status === 'paid' && keep) {
        // El negocio se la queda: la factura sigue como está.
        await this.audit.write({
          tenantId,
          userId,
          action: 'reservation.signal_kept',
          entityType: 'Reservation',
          entityId: r.id,
          changes: { reason, invoiceId: invoice.id },
        });
      } else if (invoice.status === 'paid') {
        const credit = await this.invoices.rectify({
          originalInvoiceId: invoice.id,
          tenantId,
          userId,
          input: {
            rectificationType: 'R1',
            reason: `${reason}: abono de la señal`,
            correctionMethod: 'by_differences',
            items: invoice.items.map((i) => ({
              description: `Abono de la señal — ${i.description}`,
              quantity: 1,
              unitPrice: -Number(i.unitPrice) * Number(i.quantity),
              taxRate: i.taxRate,
              taxCategory: i.taxCategory,
            })),
          },
          meta: {},
        });
        await this.eventBus.emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId,
          type: 'reservation.signal_credit_pending',
          title: `Señal por devolver — trastero ${r.unit.code}`,
          body: `${reason}. La señal estaba cobrada: revisa el abono en borrador, emítelo y devuelve el importe si corresponde.`,
          link: `/invoices/${credit.id}`,
          facilityId: r.unit.facilityId,
        } satisfies StaffNoticePayload);
      } else if (invoice.amountPaid > 0) {
        // Cobrada en parte no se puede anular: lo decide el equipo.
        await this.eventBus.emitAsync(DOMAIN_EVENTS.staff_notice, {
          tenantId,
          type: 'reservation.signal_partially_paid',
          title: `Señal cobrada en parte — trastero ${r.unit.code}`,
          body: `${reason}. La factura de la señal tiene un cobro parcial: revísala y devuelve lo cobrado si corresponde.`,
          link: `/invoices/${invoice.id}`,
          facilityId: r.unit.facilityId,
        } satisfies StaffNoticePayload);
      } else if (['draft', 'issued', 'overdue'].includes(invoice.status)) {
        await this.invoices.cancel({
          tenantId,
          userId,
          invoiceId: invoice.id,
          input: { reason },
          meta: {},
        });
      }
    } catch (err) {
      this.logger.warn(`Señal de la reserva ${r.id} sin resolver: ${String(err)}`);
    }
  }

  async convertToContract(args: {
    tenantId: string;
    userId: string;
    reservationId: string;
    facilityScope?: string[] | null;
    input: ConvertReservationInput;
    meta: RequestMeta;
  }): Promise<ContractDto> {
    const existing = await this.findOrThrow(args.tenantId, args.reservationId, args.facilityScope);
    if (existing.status !== 'pending' && existing.status !== 'confirmed') {
      throw new BadRequestException({
        code: 'reservation_not_convertible',
        message: 'Solo se pueden convertir reservas pending o confirmed',
      });
    }
    const customerId = args.input.customerId ?? existing.customerId;
    if (!customerId) {
      throw new BadRequestException({
        code: 'customer_required',
        message: 'La reserva no tiene customer; envia customerId',
      });
    }

    // Mismo camino que un alta normal: propietario del local, local por abrir,
    // inquilino sin fianza… y la reserva queda convertida en la misma transacción.
    const contract = await this.contracts.create({
      tenantId: args.tenantId,
      userId: args.userId,
      facilityScope: args.facilityScope ?? null,
      meta: args.meta,
      input: CreateContractSchema.parse({
        customerId,
        unitId: existing.unitId,
        startDate: args.input.startDate,
        ...(args.input.endDate ? { endDate: args.input.endDate } : {}),
        priceMonthly: args.input.priceMonthly,
        discountAmount: args.input.discountAmount,
        ...(args.input.discountReason ? { discountReason: args.input.discountReason } : {}),
        depositAmount: args.input.depositAmount,
        billingCycle: args.input.billingCycle,
        reservationId: args.reservationId,
      }),
    });

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'reservation.converted',
      entityType: 'Reservation',
      entityId: args.reservationId,
      changes: { contractId: contract.id, contractNumber: contract.contractNumber },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.contracts.detail(args.tenantId, contract.id);
  }

  /** Pone el trastero en `reserved` (asume que el caller validó que estaba
   * available) + deja rastro en el historial de estados. */
  private async reserveUnitInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    unitId: string,
    userId: string | null,
    reason: string,
  ): Promise<void> {
    await tx.unit.update({ where: { id: unitId }, data: { status: 'reserved' } });
    await tx.unitStatusHistory.create({
      data: {
        tenantId,
        unitId,
        previousStatus: 'available',
        newStatus: 'reserved',
        changedByUserId: userId,
        reason,
      },
    });
  }

  /**
   * Marca como `expired` las reservas pending/confirmed cuyo `valid_until` ya
   * pasó Y **libera el trastero** (reserved → available) si la reserva lo tenía
   * retenido y no queda otra reserva viva. Antes solo marcaba el estado sin
   * soltar la unidad → quedaba `reserved` para siempre. Llamado por el cron.
   */
  async expireDue(tenantId: string): Promise<{ expired: number }> {
    const due = await this.prisma.withTenant(
      (tx) =>
        tx.reservation.findMany({
          where: { status: { in: ['pending', 'confirmed'] }, validUntil: { lt: new Date() } },
          select: {
            id: true,
            unitId: true,
            status: true,
            depositInvoiceId: true,
            unit: { select: { code: true, facilityId: true } },
          },
        }),
      tenantId,
    );
    // Cada reserva por separado y solo si sigue como se leyó: una convertida
    // entretanto no se caduca, y un fallo no impide las demás.
    const expired: typeof due = [];
    const releasedUnitIds: string[] = [];
    for (const r of due) {
      try {
        await this.prisma.withTenant(async (tx) => {
          const { count } = await tx.reservation.updateMany({
            where: { id: r.id, status: r.status, validUntil: { lt: new Date() } },
            data: { status: 'expired' },
          });
          if (count === 0) return;
          expired.push(r);
          if (r.status === 'confirmed') {
            const didRelease = await releaseReservedUnit(tx, {
              tenantId,
              unitId: r.unitId,
              reservationId: r.id,
              reason: `Reserva ${r.id} caducada`,
            });
            if (didRelease) releasedUnitIds.push(r.unitId);
          }
        }, tenantId);
      } catch (err) {
        this.logger.error(`No se ha podido caducar la reserva ${r.id}: ${String(err)}`);
      }
    }
    if (expired.some((r) => r.depositInvoiceId)) {
      const keep = (await this.getSettings(tenantId)).signalPolicy === 'keep';
      for (const r of expired) await this.settleSignal(tenantId, null, r, 'Reserva caducada', keep);
    }
    // Tras el commit: el trastero liberado queda disponible → avisar a la lista
    // de espera de su tipo (el listener corre en el worker, donde vive el cron).
    for (const unitId of releasedUnitIds) {
      this.eventBus.emit(DOMAIN_EVENTS.unit_available, {
        tenantId,
        unitId,
      } satisfies UnitAvailablePayload);
    }
    return { expired: expired.length };
  }

  /**
   * Versión cross-tenant para el cron: expira las reservas caducadas de TODOS
   * los tenants que tengan alguna. Resuelve los tenants con `PrismaAdminService`
   * y delega en `expireDue(tenantId)` (con RLS) por cada uno.
   */
  async expireDueAll(): Promise<{ expired: number }> {
    const tenants = await this.admin.reservation.findMany({
      where: { status: { in: ['pending', 'confirmed'] }, validUntil: { lt: new Date() } },
      select: { tenantId: true },
      distinct: ['tenantId'],
    });
    let expired = 0;
    for (const t of tenants) {
      try {
        const res = await this.expireDue(t.tenantId);
        expired += res.expired;
      } catch (err) {
        // Un negocio que falla no deja retenidos los trasteros de los demás.
        this.logger.error(
          `[reservations] reservas caducadas de ${t.tenantId}: ${(err as Error).message}`,
        );
      }
    }
    return { expired };
  }

  private async findOrThrow(
    tenantId: string,
    reservationId: string,
    facilityScope?: string[] | null,
  ): Promise<ReservationWithRelations> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.reservation.findUnique({
          where: { id: reservationId },
          include: RESERVATION_INCLUDE,
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'reservation_not_found',
        message: 'Reserva no encontrada',
      });
    }
    assertFacilityAllowed(facilityScope, row.unit.facilityId);
    return row;
  }

  private assertTransition(from: ReservationStatus, to: ReservationStatusValue): void {
    const allowed: Record<ReservationStatusValue, ReservationStatusValue[]> = {
      pending: ['confirmed', 'cancelled', 'expired'],
      confirmed: ['cancelled', 'expired', 'converted'],
      expired: [],
      converted: [],
      cancelled: [],
    };
    if (!allowed[from as ReservationStatusValue].includes(to)) {
      throw new BadRequestException({
        code: 'invalid_reservation_transition',
        message: `Transicion invalida: ${from} -> ${to}`,
      });
    }
  }

  private unitHeld(): ConflictException {
    return new ConflictException({
      code: 'unit_held_by_other',
      message: 'Este trastero está guardado para otra persona: elige otro o espera a que se libere',
    });
  }

  /** Cambia el estado solo si sigue como se leyó: dos clics no hacen la acción dos veces. */
  private async claimStatus(
    tx: Prisma.TransactionClient,
    id: string,
    from: ReservationStatus,
    data: Prisma.ReservationUncheckedUpdateManyInput,
  ): Promise<void> {
    const { count } = await tx.reservation.updateMany({ where: { id, status: from }, data });
    if (count === 0) {
      throw new ConflictException({
        code: 'reservation_changed',
        message: 'Esta reserva acaba de cambiar: recarga la página',
      });
    }
  }

  private toDto(row: ReservationWithRelations): ReservationDto {
    const customerName = row.customer
      ? row.customer.customerType === 'business'
        ? (row.customer.companyName ?? 'Empresa')
        : [row.customer.firstName, row.customer.lastName].filter(Boolean).join(' ').trim() ||
          'Sin nombre'
      : null;
    return {
      id: row.id,
      unitId: row.unitId,
      unitCode: row.unit.code,
      facilityId: row.unit.facilityId,
      facilityName: row.unit.facility.name,
      customerId: row.customerId,
      customerName,
      status: row.status as ReservationStatusValue,
      validFrom: row.validFrom.toISOString(),
      validUntil: row.validUntil.toISOString(),
      depositPaid: row.depositPaid,
      depositAmount: Number(row.depositAmount),
      depositInvoiceId: row.depositInvoiceId,
      unitPriceMonthly: Number(row.unit.basePriceMonthly),
      notes: row.notes,
      convertedContractId: row.convertedContractId,
      cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
      cancelReason: row.cancelReason,
      assignedToUserId: row.assignedToUserId,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
