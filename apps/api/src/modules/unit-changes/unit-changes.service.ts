import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { rentTax } from '@storageos/shared';

import { assertFacilityAllowed, resolveFacilityFilter } from '../../common/facility-scope';
import { formatDateLong, formatEur, todayInTimezone } from '../../common/format';
import { noLiveReservationWhere, unitHeldByOther } from '../../common/unit-holds';
import { DOMAIN_EVENTS, type UnitRequestResolvedPayload } from '../automations/domain-events';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

import type { Prisma } from '@storageos/database';
import type {
  PortalUnitChangeRequestInput,
  ProposeUnitChangeInput,
  UnitChangeProposalDto,
  PortalUnitChangeRequestDto,
  ResolveUnitChangeRequestInput,
  UnitAlternativeDto,
  UnitChangeRequestDto,
  UnitChangeRequestStatus,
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

@Injectable()
export class UnitChangesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly events: EventEmitter2,
  ) {}

  // ---- portal ----

  async createFromPortal(args: {
    tenantId: string;
    customerId: string;
    input: PortalUnitChangeRequestInput;
  }): Promise<PortalUnitChangeRequestDto> {
    const { tenantId, customerId, input } = args;
    if (input.desiredDate && input.desiredDate < todayInTimezone().toISOString().slice(0, 10)) {
      throw new BadRequestException({
        code: 'invalid_date',
        message: 'La fecha del cambio no puede ser anterior a hoy',
      });
    }
    const yearAhead = new Date(todayInTimezone());
    yearAhead.setUTCFullYear(yearAhead.getUTCFullYear() + 1);
    if (input.desiredDate && input.desiredDate > yearAhead.toISOString().slice(0, 10)) {
      throw new BadRequestException({
        code: 'invalid_date',
        message: 'La fecha del cambio no puede pasar de un año',
      });
    }
    // Solo una petición abierta por contrato: la segunda sería el mismo trabajo.
    const repeated = await this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.count({
          where: {
            tenantId,
            customerId,
            status: 'pending',
            contractId: input.contractId ?? null,
            ...(input.contractId ? {} : { note: input.note }),
          },
        }),
      tenantId,
    );
    if (repeated > 0) {
      throw new ConflictException({
        code: 'unit_change_already_pending',
        message: 'Ya tienes una solicitud de cambio pendiente: te responderemos pronto',
      });
    }
    // Si indica contrato, validamos que es suyo.
    let contractFacilityId: string | null = null;
    let contractKind: string | null = null;
    if (input.contractId) {
      const contractId = input.contractId;
      const owned = await this.prisma.withTenant(
        (tx) =>
          tx.contract.findFirst({
            where: {
              id: contractId,
              tenantId,
              customerId,
              deletedAt: null,
              status: { in: ['active', 'ending'] },
            },
            select: {
              id: true,
              endDate: true,
              unit: {
                select: { facilityId: true, unitType: { select: { propertyKind: true } } },
              },
            },
          }),
        tenantId,
      );
      if (!owned) {
        throw new NotFoundException({
          code: 'contract_not_found',
          message: 'Contrato no encontrado',
        });
      }
      contractFacilityId = owned.unit.facilityId;
      contractKind = owned.unit.unitType?.propertyKind ?? 'storage';
      // Con la baja pedida, el cambio no puede ser para después de irse.
      if (
        input.desiredDate &&
        owned.endDate &&
        input.desiredDate > owned.endDate.toISOString().slice(0, 10)
      ) {
        throw new BadRequestException({
          code: 'invalid_date',
          message: 'La fecha del cambio es posterior a tu baja',
        });
      }
    }
    // Trastero elegido: libre y del mismo local que el suyo.
    if (input.targetUnitId) {
      const targetUnitId = input.targetUnitId;
      if (!contractFacilityId) {
        throw new BadRequestException({
          code: 'contract_required',
          message: 'Indica qué trastero quieres cambiar',
        });
      }
      const free = await this.prisma.withTenant(async (tx) => {
        const target = await tx.unit.findFirst({
          where: {
            id: targetUnitId,
            tenantId,
            facilityId: contractFacilityId!,
            status: 'available',
            unitType: { propertyKind: contractKind === 'housing' ? 'housing' : 'storage' },
            ...noLiveReservationWhere(),
          },
          select: { id: true },
        });
        return !!target && !(await unitHeldByOther(tx, { unitId: target.id }));
      }, tenantId);
      if (!free) {
        throw new BadRequestException({
          code: 'unit_not_available',
          message: 'Ese trastero ya no está disponible',
        });
      }
    }
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.create({
          data: {
            tenantId,
            customerId,
            contractId: input.contractId ?? null,
            targetUnitId: input.targetUnitId ?? null,
            desiredDate: input.desiredDate ? new Date(`${input.desiredDate}T00:00:00Z`) : null,
            note: input.note,
            status: 'pending',
          },
          include: PORTAL_INCLUDE,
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
      type: 'unit_change.requested',
      title: `Cambio de trastero solicitado — ${customerName(customer)}`,
      body: (created.targetUnit
        ? `Quiere el trastero ${created.targetUnit.code}${input.desiredDate ? ` desde el ${input.desiredDate}` : ''}. ${input.note}`
        : input.note
      )
        .trim()
        .slice(0, 140),
      link: '/unit-change-requests',
      contractId: created.contractId,
    });
    return this.toPortalDto(created);
  }

  /** El inquilino anula su petición mientras nadie la haya respondido. */
  async cancelFromPortal(tenantId: string, customerId: string, id: string): Promise<void> {
    const request = await this.prisma.withTenant(async (tx) => {
      const { count } = await tx.unitChangeRequest.updateMany({
        where: { id, tenantId, customerId, status: 'pending' },
        data: { status: 'cancelled', handledAt: new Date() },
      });
      if (count === 0) return null;
      return tx.unitChangeRequest.findUnique({ where: { id }, include: PORTAL_INCLUDE });
    }, tenantId);
    if (!request) {
      throw new NotFoundException({
        code: 'request_not_found',
        message: 'No hay ninguna solicitud pendiente que anular',
      });
    }
    await this.notifications.create(tenantId, {
      type: 'unit_change.requested',
      title: 'Cambio de trastero anulado por el inquilino',
      body: request.targetUnit
        ? `Ya no quiere el trastero ${request.targetUnit.code}.`
        : 'Ha anulado su solicitud de cambio.',
      link: '/unit-change-requests',
      contractId: request.contractId,
    });
  }

  /** El equipo propone la cuota (y la fecha) antes de trasladar. */
  async propose(args: {
    tenantId: string;
    id: string;
    input: ProposeUnitChangeInput;
    facilityScope?: string[] | null;
  }): Promise<UnitChangeRequestDto> {
    const { tenantId, id, input } = args;
    await this.pendingContractId(tenantId, id, args.facilityScope);
    const date = input.date || null;
    if (date && date < todayInTimezone().toISOString().slice(0, 10)) {
      throw new BadRequestException({
        code: 'invalid_date',
        message: 'La fecha propuesta no puede ser anterior a hoy',
      });
    }
    const updated = await this.prisma.withTenant(async (tx) => {
      const { count } = await tx.unitChangeRequest.updateMany({
        where: { id, tenantId, status: 'pending', targetUnitId: { not: null } },
        data: {
          proposedPrice: input.price,
          proposedDate: date ? new Date(`${date}T00:00:00Z`) : null,
          proposedAt: new Date(),
          // Una propuesta nueva hay que volver a aceptarla.
          acceptedAt: null,
        },
      });
      if (count === 0) {
        throw new BadRequestException({
          code: 'request_without_unit',
          message: 'La solicitud no indica a qué trastero quiere cambiar',
        });
      }
      return tx.unitChangeRequest.findUniqueOrThrow({ where: { id }, include: STAFF_INCLUDE });
    }, tenantId);
    const dto = this.toDto(updated);
    this.events.emit(DOMAIN_EVENTS.unit_request_resolved, {
      tenantId,
      customerId: updated.customerId,
      request: 'change',
      outcome: 'proposed',
      note: `Trastero ${dto.targetUnitCode ?? ''}: ${formatEur(dto.proposal!.priceWithVat)} al mes (IVA incluido)${
        date ? `, desde el ${formatDateLong(new Date(`${date}T12:00:00Z`))}` : ''
      }.`,
      contractId: updated.contractId,
    } satisfies UnitRequestResolvedPayload);
    return dto;
  }

  /** El inquilino acepta o rechaza la propuesta. */
  async respondFromPortal(
    tenantId: string,
    customerId: string,
    id: string,
    accept: boolean,
  ): Promise<PortalUnitChangeRequestDto> {
    const updated = await this.prisma.withTenant(async (tx) => {
      const { count } = await tx.unitChangeRequest.updateMany({
        where: {
          id,
          tenantId,
          customerId,
          status: 'pending',
          proposedAt: { not: null },
          acceptedAt: null,
        },
        data: accept ? { acceptedAt: new Date() } : { status: 'cancelled', handledAt: new Date() },
      });
      if (count === 0) return null;
      return tx.unitChangeRequest.findUniqueOrThrow({ where: { id }, include: PORTAL_INCLUDE });
    }, tenantId);
    if (!updated) {
      throw new NotFoundException({
        code: 'proposal_not_found',
        message: 'No hay ninguna propuesta pendiente de tu respuesta',
      });
    }
    await this.notifications.create(tenantId, {
      type: 'unit_change.requested',
      title: accept
        ? 'El inquilino ha aceptado el cambio de trastero'
        : 'El inquilino no acepta la propuesta de cambio',
      body: accept
        ? `Ya puedes trasladarlo al ${updated.targetUnit?.code ?? 'trastero elegido'}.`
        : 'La solicitud queda anulada.',
      link: '/unit-change-requests',
      contractId: updated.contractId,
    });
    return this.toPortalDto(updated);
  }

  async listForCustomer(
    tenantId: string,
    customerId: string,
  ): Promise<PortalUnitChangeRequestDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.findMany({
          where: { tenantId, customerId },
          orderBy: { createdAt: 'desc' },
          include: PORTAL_INCLUDE,
        }),
      tenantId,
    );
    return rows.map((r) => this.toPortalDto(r));
  }

  // ---- staff ----

  /** Nº de solicitudes de cambio de trastero pendientes de atender. */
  async countPending(tenantId: string, facilityScope?: string[] | null): Promise<number> {
    const ids = resolveFacilityFilter(facilityScope, undefined);
    if (ids === null) return 0;
    return this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.count({
          where: { tenantId, status: 'pending', ...this.facilityWhere(ids, undefined) },
        }),
      tenantId,
    );
  }

  /** El local es el del trastero del contrato; sin contrato es de toda la empresa. */
  private facilityWhere(
    ids: string[] | undefined,
    facilityId: string | undefined,
  ): Prisma.UnitChangeRequestWhereInput {
    if (!ids) return {};
    return facilityId
      ? { contract: { unit: { facilityId: { in: ids } } } }
      : { OR: [{ contract: { unit: { facilityId: { in: ids } } } }, { contractId: null }] };
  }

  async list(
    tenantId: string,
    status?: string,
    filters: { facilityId?: string; facilityScope?: string[] | null } = {},
  ): Promise<UnitChangeRequestDto[]> {
    const ids = resolveFacilityFilter(filters.facilityScope, filters.facilityId);
    if (ids === null) return [];
    const facility = this.facilityWhere(ids, filters.facilityId);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.findMany({
          where: { tenantId, ...(status ? { status } : {}), ...facility },
          orderBy: { createdAt: 'desc' },
          include: STAFF_INCLUDE,
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  /** Contrato de una solicitud pendiente, para trasladarlo desde ella. */
  async pendingContractId(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<string> {
    const r = await this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.findFirst({
          where: { id, tenantId },
          select: {
            status: true,
            contractId: true,
            contract: { select: { unit: { select: { facilityId: true } } } },
          },
        }),
      tenantId,
    );
    if (!r) {
      throw new NotFoundException({
        code: 'request_not_found',
        message: 'Solicitud no encontrada',
      });
    }
    if (r.contract) assertFacilityAllowed(facilityScope, r.contract.unit.facilityId);
    if (r.status !== 'pending') {
      throw new BadRequestException({
        code: 'already_resolved',
        message: 'La solicitud ya está resuelta',
      });
    }
    if (!r.contractId) {
      throw new BadRequestException({
        code: 'request_without_contract',
        message: 'La solicitud no indica qué contrato trasladar',
      });
    }
    return r.contractId;
  }

  /** Trasteros libres del local parecidos al que pidió (o al que tiene). */
  async alternatives(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<UnitAlternativeDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const r = await tx.unitChangeRequest.findFirst({
        where: { id, tenantId },
        select: {
          contract: { select: { unit: { select: { facilityId: true, areaM2: true } } } },
          targetUnit: { select: { areaM2: true, unitTypeId: true } },
        },
      });
      if (!r) {
        throw new NotFoundException({
          code: 'request_not_found',
          message: 'Solicitud no encontrada',
        });
      }
      if (!r.contract) return [];
      assertFacilityAllowed(facilityScope, r.contract.unit.facilityId);
      const wanted = Number(r.targetUnit?.areaM2 ?? r.contract.unit.areaM2 ?? 0);
      const units = await tx.unit.findMany({
        where: {
          tenantId,
          facilityId: r.contract.unit.facilityId,
          status: 'available',
          ...noLiveReservationWhere(),
        },
        include: { unitType: { select: { name: true } } },
      });
      return units
        .sort(
          (a, b) =>
            Math.abs(Number(a.areaM2 ?? 0) - wanted) - Math.abs(Number(b.areaM2 ?? 0) - wanted),
        )
        .slice(0, 5)
        .map((u) => ({
          unitId: u.id,
          unitCode: u.code,
          unitTypeName: u.unitType?.name ?? null,
          areaM2: u.areaM2 == null ? null : Number(u.areaM2),
          priceMonthly: Number(u.basePriceMonthly),
        }));
    }, tenantId);
  }

  async resolve(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: ResolveUnitChangeRequestInput;
    facilityScope?: string[] | null;
    /** El traslado ya está hecho o programado. */
    moved?: boolean;
  }): Promise<UnitChangeRequestDto> {
    const { tenantId, userId, id, input } = args;
    const existing = await this.prisma.withTenant(
      (tx) =>
        tx.unitChangeRequest.findFirst({
          where: { id, tenantId },
          select: {
            status: true,
            contract: { select: { unit: { select: { facilityId: true } } } },
          },
        }),
      tenantId,
    );
    if (!existing) {
      throw new NotFoundException({
        code: 'request_not_found',
        message: 'Solicitud no encontrada',
      });
    }
    const facilityId = existing.contract?.unit.facilityId;
    if (facilityId) assertFacilityAllowed(args.facilityScope, facilityId);
    if (existing.status !== 'pending') {
      throw new BadRequestException({
        code: 'already_resolved',
        message: 'La solicitud ya está resuelta',
      });
    }
    const updated = await this.prisma.withTenant(async (tx) => {
      // Reclamo: de dos respuestas a la vez solo una avisa al inquilino.
      const { count } = await tx.unitChangeRequest.updateMany({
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
      return tx.unitChangeRequest.findUniqueOrThrow({ where: { id }, include: STAFF_INCLUDE });
    }, tenantId);
    this.events.emit(DOMAIN_EVENTS.unit_request_resolved, {
      tenantId,
      customerId: updated.customerId,
      request: 'change',
      outcome: args.moved ? 'moved' : input.status,
      note: input.resolutionNote?.trim() || null,
      contractId: updated.contractId,
    } satisfies UnitRequestResolvedPayload);
    return this.toDto(updated);
  }

  // ---- mappers ----

  private toPortalDto(r: {
    id: string;
    note: string;
    status: string;
    resolutionNote: string | null;
    createdAt: Date;
    desiredDate: Date | null;
    contract: ContractKind | null;
    targetUnit: { code: string } | null;
    proposedPrice: unknown;
    proposedDate: Date | null;
    proposedAt: Date | null;
    acceptedAt: Date | null;
  }): PortalUnitChangeRequestDto {
    return {
      id: r.id,
      contractNumber: r.contract?.contractNumber ?? null,
      targetUnitCode: r.targetUnit?.code ?? null,
      desiredDate: r.desiredDate?.toISOString().slice(0, 10) ?? null,
      note: r.note,
      status: r.status as UnitChangeRequestStatus,
      resolutionNote: r.resolutionNote,
      createdAt: r.createdAt.toISOString(),
      proposal: proposalOf(r),
    };
  }

  private toDto(r: {
    id: string;
    customerId: string;
    contractId: string | null;
    note: string;
    status: string;
    resolutionNote: string | null;
    createdAt: Date;
    handledAt: Date | null;
    assignedToUserId: string | null;
    desiredDate: Date | null;
    targetUnitId: string | null;
    targetUnit: { id: string; code: string; basePriceMonthly: unknown; status: string } | null;
    customer: {
      customerType: string;
      firstName: string | null;
      lastName: string | null;
      companyName: string | null;
    } | null;
    contract: {
      contractNumber: string;
      priceMonthly: unknown;
      unit: { code: string; unitType: { propertyKind: string } | null } | null;
    } | null;
    proposedPrice: unknown;
    proposedDate: Date | null;
    proposedAt: Date | null;
    acceptedAt: Date | null;
  }): UnitChangeRequestDto {
    return {
      id: r.id,
      customerId: r.customerId,
      customerName: customerName(r.customer),
      contractId: r.contractId,
      contractNumber: r.contract?.contractNumber ?? null,
      unitCode: r.contract?.unit?.code ?? null,
      targetUnitId: r.targetUnitId,
      targetUnitCode: r.targetUnit?.code ?? null,
      targetUnitPrice: r.targetUnit ? Number(r.targetUnit.basePriceMonthly) : null,
      targetUnitFree: r.targetUnit ? r.targetUnit.status === 'available' : null,
      currentPrice: r.contract ? Number(r.contract.priceMonthly) : null,
      desiredDate: r.desiredDate?.toISOString().slice(0, 10) ?? null,
      note: r.note,
      status: r.status as UnitChangeRequestStatus,
      resolutionNote: r.resolutionNote,
      assignedToUserId: r.assignedToUserId,
      createdAt: r.createdAt.toISOString(),
      handledAt: r.handledAt?.toISOString() ?? null,
      proposal: proposalOf(r),
    };
  }
}

const CONTRACT_KIND = {
  select: {
    contractNumber: true,
    priceMonthly: true,
    unit: { select: { code: true, unitType: { select: { propertyKind: true } } } },
  },
} as const;

const PORTAL_INCLUDE = {
  contract: CONTRACT_KIND,
  targetUnit: { select: { code: true } },
} as const;

const STAFF_INCLUDE = {
  customer: {
    select: { customerType: true, firstName: true, lastName: true, companyName: true },
  },
  contract: CONTRACT_KIND,
  targetUnit: { select: { id: true, code: true, basePriceMonthly: true, status: true } },
} as const;

interface ContractKind {
  contractNumber: string;
  unit: { unitType: { propertyKind: string } | null } | null;
}

function proposalOf(r: {
  proposedPrice: unknown;
  proposedDate: Date | null;
  proposedAt: Date | null;
  acceptedAt: Date | null;
  contract: ContractKind | null;
}): UnitChangeProposalDto | null {
  if (!r.proposedAt || r.proposedPrice == null) return null;
  const price = Number(r.proposedPrice);
  const { taxRate } = rentTax(r.contract?.unit?.unitType?.propertyKind);
  return {
    price,
    priceWithVat: Math.round(price * (100 + taxRate)) / 100,
    date: r.proposedDate?.toISOString().slice(0, 10) ?? null,
    acceptedAt: r.acceptedAt?.toISOString() ?? null,
  };
}
