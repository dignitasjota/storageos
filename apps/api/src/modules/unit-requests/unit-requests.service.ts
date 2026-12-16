import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { rentTax } from '@storageos/shared';

import { assertFacilityAllowed, optionalFacilityWhere } from '../../common/facility-scope';
import { noLiveReservationWhere } from '../../common/unit-holds';
import { DOMAIN_EVENTS, type UnitRequestResolvedPayload } from '../automations/domain-events';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { toActiveUnitOffer } from '../promotions/promotions.service';
import { WaitlistService } from '../waitlist/waitlist.service';

import type {
  AvailableUnitDto,
  PortalUnitRequestInput,
  PortalUnitRequestDto,
  ResolveUnitRequestInput,
  UnitRequestDto,
  UnitRequestToWaitlistInput,
  UnitRequestStatus,
} from '@storageos/shared';

function customerName(
  c: {
    customerType: string;
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
  } | null,
): string {
  if (!c) return 'Cliente';
  if (c.customerType === 'business') return c.companyName ?? 'Empresa';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
}

const num = (d: { toString(): string } | null): number | null => (d == null ? null : Number(d));

@Injectable()
export class UnitRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
    private readonly waitlist: WaitlistService,
  ) {}

  // ---- portal ----

  /**
   * Trasteros `available` de los locales donde el inquilino tiene un contrato
   * activo/en baja. Le damos transparencia para que solicite uno adicional.
   */
  async availableForCustomer(tenantId: string, customerId: string): Promise<AvailableUnitDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const contracts = await tx.contract.findMany({
        where: { tenantId, customerId, status: { in: ['active', 'ending'] }, deletedAt: null },
        select: { unit: { select: { facilityId: true } } },
      });
      const facilityIds = [...new Set(contracts.map((c) => c.unit.facilityId))];
      if (facilityIds.length === 0) return [];
      // El que se le guarda desde la lista de espera también lo puede contratar aquí.
      const holds = await tx.waitlistEntry.findMany({
        where: {
          tenantId,
          customerId,
          status: 'notified',
          heldUnitId: { not: null },
          holdExpiresAt: { gt: new Date() },
        },
        select: { heldUnitId: true, holdExpiresAt: true },
      });
      const heldUntil = new Map(holds.map((h) => [h.heldUnitId!, h.holdExpiresAt!.toISOString()]));
      const [units, promos] = await Promise.all([
        tx.unit.findMany({
          where: {
            tenantId,
            facility: { deletedAt: null, isActive: true },
            unitType: { isActive: true },
            OR: [
              {
                facilityId: { in: facilityIds },
                status: 'available',
                ...noLiveReservationWhere(),
              },
              { id: { in: [...heldUntil.keys()] }, status: 'reserved' },
            ],
          },
          orderBy: [{ facilityId: 'asc' }, { code: 'asc' }],
          include: {
            facility: { select: { name: true } },
            unitType: { select: { id: true, name: true, propertyKind: true } },
          },
        }),
        tx.promotion.findMany({
          where: { tenantId, isActive: true, discountType: 'free_months' },
        }),
      ]);
      const offers = new Map(
        promos
          .map((p) => toActiveUnitOffer(p))
          .filter((o): o is NonNullable<typeof o> => o !== null)
          .map((o) => [o.unitId, o]),
      );
      // Primero el guardado; el resto, por local y código en orden natural (2 antes que 10).
      units.sort(
        (a, b) =>
          Number(heldUntil.has(b.id)) - Number(heldUntil.has(a.id)) ||
          a.facility.name.localeCompare(b.facility.name, 'es') ||
          a.code.localeCompare(b.code, 'es', { numeric: true }),
      );
      return units.map((u) => ({
        propertyKind:
          u.unitType?.propertyKind === 'housing' ? ('housing' as const) : ('storage' as const),
        heldUntil: heldUntil.get(u.id) ?? null,
        id: u.id,
        code: u.code,
        facilityId: u.facilityId,
        facilityName: u.facility.name,
        unitTypeId: u.unitType?.id ?? null,
        unitTypeName: u.unitType?.name ?? null,
        areaM2: num(u.areaM2),
        priceMonthly: num(u.basePriceMonthly),
        taxRate: rentTax(u.unitType?.propertyKind).taxRate,
        offer: (() => {
          const o = offers.get(u.id);
          return o ? { code: o.code, freeMonths: o.freeMonths, validUntil: o.validUntil } : null;
        })(),
      }));
    }, tenantId);
  }

  async createFromPortal(args: {
    tenantId: string;
    customerId: string;
    input: PortalUnitRequestInput;
  }): Promise<PortalUnitRequestDto> {
    const { tenantId, customerId, input } = args;
    // Local y tipo, si vienen, tienen que ser de este negocio (no se guardan ids ajenos).
    const [facilityOk, typeOk] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          input.facilityId
            ? tx.facility.count({ where: { id: input.facilityId, tenantId, deletedAt: null } })
            : Promise.resolve(1),
          input.unitTypeId
            ? tx.unitType.count({ where: { id: input.unitTypeId, tenantId } })
            : Promise.resolve(1),
        ]),
      tenantId,
    );
    if (facilityOk === 0 || typeOk === 0) {
      throw new NotFoundException({ code: 'not_found', message: 'Local o tipo no encontrado' });
    }
    // Si indica un trastero concreto, validamos que existe, está libre y es del local.
    if (input.unitId) {
      const unitId = input.unitId;
      const unit = await this.prisma.withTenant(
        (tx) =>
          tx.unit.findFirst({
            where: { id: unitId, tenantId },
            select: { status: true, facilityId: true },
          }),
        tenantId,
      );
      if (!unit) {
        throw new NotFoundException({ code: 'unit_not_found', message: 'Trastero no encontrado' });
      }
      if (
        unit.status !== 'available' ||
        (input.facilityId && unit.facilityId !== input.facilityId)
      ) {
        throw new BadRequestException({
          code: 'unit_not_available',
          message: 'Ese trastero ya no está disponible',
        });
      }
    }
    const repeated = await this.prisma.withTenant(
      (tx) =>
        tx.unitRequest.count({
          where: {
            tenantId,
            customerId,
            status: 'pending',
            facilityId: input.facilityId ?? null,
            unitTypeId: input.unitTypeId ?? null,
            unitId: input.unitId ?? null,
            note: input.note ?? '',
          },
        }),
      tenantId,
    );
    if (repeated > 0) {
      throw new ConflictException({
        code: 'unit_request_already_pending',
        message: 'Ya nos has pedido esto: te responderemos pronto',
      });
    }
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.unitRequest.create({
          data: {
            tenantId,
            customerId,
            facilityId: input.facilityId ?? null,
            unitTypeId: input.unitTypeId ?? null,
            unitId: input.unitId ?? null,
            note: input.note ?? '',
            status: 'pending',
          },
          include: this.portalInclude(),
        }),
      tenantId,
    );
    const customer = await this.prisma.withTenant(
      (tx) =>
        tx.customer.findFirst({
          where: { id: customerId, tenantId },
          select: { customerType: true, firstName: true, lastName: true, companyName: true },
        }),
      tenantId,
    );
    await this.notifications.create(tenantId, {
      type: 'unit_request.created',
      title: `Trastero adicional solicitado — ${customerName(customer)}`,
      body: (input.note ?? created.unit?.code ?? created.unitType?.name ?? '').slice(0, 140),
      link: '/unit-requests',
      facilityId: created.facilityId,
      unitId: created.unitId,
    });
    return this.toPortalDto(created);
  }

  async listForCustomer(tenantId: string, customerId: string): Promise<PortalUnitRequestDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.unitRequest.findMany({
          where: { tenantId, customerId },
          orderBy: { createdAt: 'desc' },
          include: this.portalInclude(),
        }),
      tenantId,
    );
    return rows.map((r) => this.toPortalDto(r));
  }

  // ---- staff ----

  async countPending(tenantId: string, facilityScope?: string[] | null): Promise<number> {
    const facility = optionalFacilityWhere(facilityScope, undefined);
    if (!facility) return 0;
    return this.prisma.withTenant(
      (tx) => tx.unitRequest.count({ where: { tenantId, status: 'pending', ...facility } }),
      tenantId,
    );
  }

  async list(
    tenantId: string,
    status?: string,
    filters: { facilityId?: string; facilityScope?: string[] | null } = {},
  ): Promise<UnitRequestDto[]> {
    const facility = optionalFacilityWhere(filters.facilityScope, filters.facilityId);
    if (!facility) return [];
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.unitRequest.findMany({
          where: { tenantId, ...(status ? { status } : {}), ...facility },
          orderBy: { createdAt: 'desc' },
          include: this.staffInclude(),
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  /** No hay hueco ahora: le apunta a la cola y da la solicitud por atendida. */
  async toWaitlist(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: UnitRequestToWaitlistInput;
    facilityScope?: string[] | null;
  }): Promise<UnitRequestDto> {
    const { tenantId, id, input } = args;
    const request = await this.prisma.withTenant(
      (tx) =>
        tx.unitRequest.findFirst({
          where: { id, tenantId },
          select: { status: true, customerId: true, facilityId: true, unitTypeId: true },
        }),
      tenantId,
    );
    if (!request) {
      throw new NotFoundException({
        code: 'request_not_found',
        message: 'Solicitud no encontrada',
      });
    }
    const facilityId = input.facilityId ?? request.facilityId;
    const unitTypeId = input.unitTypeId ?? request.unitTypeId;
    if (!facilityId || !unitTypeId) {
      throw new BadRequestException({
        code: 'facility_and_type_required',
        message: 'Elige el local y el tamaño',
      });
    }
    if (request.status !== 'pending') {
      throw new BadRequestException({
        code: 'already_resolved',
        message: 'La solicitud ya está resuelta',
      });
    }
    const joined = await this.waitlist.joinFromRequest({
      tenantId,
      customerId: request.customerId,
      facilityId,
      unitTypeId,
      facilityScope: args.facilityScope ?? null,
    });
    return this.resolve({
      tenantId,
      userId: args.userId,
      id,
      input: {
        status: 'handled',
        resolutionNote: `Te hemos apuntado a la lista de espera de ${joined.unitTypeName} en ${joined.facilityName}: te avisaremos en cuanto haya uno libre.`,
      },
      facilityScope: args.facilityScope ?? null,
    });
  }

  async resolve(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: ResolveUnitRequestInput;
    facilityScope?: string[] | null;
  }): Promise<UnitRequestDto> {
    const { tenantId, userId, id, input } = args;
    const existing = await this.prisma.withTenant(
      (tx) =>
        tx.unitRequest.findFirst({
          where: { id, tenantId },
          select: { status: true, facilityId: true },
        }),
      tenantId,
    );
    if (!existing) {
      throw new NotFoundException({
        code: 'request_not_found',
        message: 'Solicitud no encontrada',
      });
    }
    const facilityId = existing.facilityId;
    if (facilityId) assertFacilityAllowed(args.facilityScope, facilityId);
    if (existing.status !== 'pending') {
      throw new BadRequestException({
        code: 'already_resolved',
        message: 'La solicitud ya está resuelta',
      });
    }
    const updated = await this.prisma.withTenant(async (tx) => {
      // Reclamo: de dos respuestas a la vez solo una avisa al inquilino.
      const { count } = await tx.unitRequest.updateMany({
        where: { id, status: 'pending' },
        data: {
          status: input.status,
          resolutionNote: input.resolutionNote ?? null,
          handledByUserId: userId,
          handledAt: new Date(),
        },
      });
      if (count === 0) {
        throw new BadRequestException({
          code: 'already_resolved',
          message: 'La solicitud ya está resuelta',
        });
      }
      return tx.unitRequest.findUniqueOrThrow({ where: { id }, include: this.staffInclude() });
    }, tenantId);
    this.events.emit(DOMAIN_EVENTS.unit_request_resolved, {
      tenantId,
      customerId: updated.customerId,
      request: 'additional',
      outcome: input.status,
      note: input.resolutionNote?.trim() || null,
    } satisfies UnitRequestResolvedPayload);
    return this.toDto(updated);
  }

  // ---- includes + mappers ----

  private portalInclude() {
    return {
      facility: { select: { name: true } },
      unitType: { select: { name: true } },
      unit: { select: { code: true } },
    } as const;
  }

  private staffInclude() {
    return {
      customer: {
        select: { customerType: true, firstName: true, lastName: true, companyName: true },
      },
      facility: { select: { name: true } },
      unitType: { select: { name: true } },
      unit: { select: { code: true } },
    } as const;
  }

  private toPortalDto(r: {
    id: string;
    note: string;
    status: string;
    createdAt: Date;
    resolutionNote: string | null;
    facility: { name: string } | null;
    unitType: { name: string } | null;
    unit: { code: string } | null;
  }): PortalUnitRequestDto {
    return {
      id: r.id,
      facilityName: r.facility?.name ?? null,
      unitTypeName: r.unitType?.name ?? null,
      unitCode: r.unit?.code ?? null,
      note: r.note,
      status: r.status as UnitRequestStatus,
      resolutionNote: r.resolutionNote,
      createdAt: r.createdAt.toISOString(),
    };
  }

  private toDto(r: {
    id: string;
    customerId: string;
    facilityId: string | null;
    unitTypeId: string | null;
    unitId: string | null;
    note: string;
    status: string;
    resolutionNote: string | null;
    createdAt: Date;
    handledAt: Date | null;
    assignedToUserId: string | null;
    customer: {
      customerType: string;
      firstName: string | null;
      lastName: string | null;
      companyName: string | null;
    } | null;
    facility: { name: string } | null;
    unitType: { name: string } | null;
    unit: { code: string } | null;
  }): UnitRequestDto {
    return {
      id: r.id,
      customerId: r.customerId,
      customerName: customerName(r.customer),
      facilityId: r.facilityId,
      facilityName: r.facility?.name ?? null,
      unitTypeId: r.unitTypeId,
      unitTypeName: r.unitType?.name ?? null,
      unitId: r.unitId,
      unitCode: r.unit?.code ?? null,
      note: r.note,
      status: r.status as UnitRequestStatus,
      resolutionNote: r.resolutionNote,
      assignedToUserId: r.assignedToUserId,
      createdAt: r.createdAt.toISOString(),
      handledAt: r.handledAt?.toISOString() ?? null,
    };
  }
}
