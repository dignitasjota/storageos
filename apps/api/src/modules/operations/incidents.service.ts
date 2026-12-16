import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  INCIDENT_CATEGORY_LABELS,
  IncidentCategoryEnum,
  parseIncidentResponseHours,
  PORTAL_INCIDENT_REOPEN_DAYS,
  type AddOpsFileInput,
  type PortalFacilityNoticeDto,
  type PortalIncidentReplyInput,
  type IncidentCategory,
  type IncidentReportDto,
  type IncidentReportRowDto,
  type IncidentResponseHours,
  type InsuranceClaimStatus,
  type MessageAttachmentUploadDto,
} from '@storageos/shared';

import { assertFacilityAllowed, optionalFacilityWhere } from '../../common/facility-scope';
import { insensitiveContains } from '../../common/insensitive-match';
import {
  addOpsFile,
  asJson,
  opsFileUploadUrl,
  opsFilesDto,
  readOpsFiles,
  removeOpsFile,
  type StoredOpsFile,
} from '../../common/ops-files';
import { pageArgs, type PageRequest } from '../../common/pagination';
import { AuditService } from '../auth/audit.service';
import {
  DOMAIN_EVENTS,
  type CustomerNotifyPayload,
  type DomainEventPayload,
} from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';
import { NotificationsService } from '../notifications/notifications.service';

import type { RequestMeta } from '../auth/auth.service';
import type {
  CustomerType,
  Incident,
  IncidentComment,
  IncidentSeverity,
  IncidentStatus,
  Prisma,
} from '@storageos/database';
import type {
  ChecklistItemDto,
  CreateIncidentInput,
  IncidentCommentDto,
  IncidentContextDto,
  IncidentCommentInput,
  IncidentDto,
  IncidentSeverityValue,
  IncidentStatusValue,
  PortalIncidentDto,
  PortalReportIncidentInput,
  TransitionIncidentInput,
  UpdateIncidentInput,
} from '@storageos/shared';

interface ListFilters {
  status?: IncidentStatusValue;
  severity?: IncidentSeverityValue;
  facilityId?: string;
  unitId?: string;
  customerId?: string;
  contractId?: string;
  assignedToUserId?: string;
  /** Locales del usuario (null = todos). */
  facilityScope?: string[] | null;
  /** Título de la incidencia. */
  search?: string;
  category?: IncidentCategory;
  /** Solo las que llevan el plazo de respuesta pasado sin responder. */
  responseOverdue?: boolean;
  page?: PageRequest;
}

type IncidentWithIncludes = Incident & {
  facility?: { name: string } | null;
  unit?: { code: string } | null;
  customer?: {
    firstName: string | null;
    lastName: string | null;
    companyName: string | null;
    customerType: CustomerType;
  } | null;
  contract?: { contractNumber: string } | null;
  assignedTo?: { fullName: string } | null;
  reportedBy?: { fullName: string } | null;
};

const INCLUDE = {
  facility: { select: { name: true } },
  unit: { select: { code: true } },
  customer: {
    select: {
      firstName: true,
      lastName: true,
      companyName: true,
      customerType: true,
    },
  },
  contract: { select: { contractNumber: true } },
  assignedTo: { select: { fullName: true } },
  reportedBy: { select: { fullName: true } },
} satisfies Prisma.IncidentInclude;

const ALLOWED_TRANSITIONS: Record<IncidentStatusValue, IncidentStatusValue[]> = {
  reported: ['investigating', 'resolved', 'dismissed'],
  investigating: ['resolved', 'dismissed', 'reported'],
  resolved: ['reported'],
  dismissed: ['reported'],
};

const HIGH_SEVERITY: ReadonlyArray<IncidentSeverityValue> = ['high', 'critical'];
/** Lo que no puede esperar cuando lo avisa un inquilino. */
const URGENT_PORTAL_CATEGORIES: ReadonlyArray<IncidentCategory> = ['water', 'lock', 'access'];
/** Un segundo «No puedo entrar» en este rato se suma a la misma incidencia. */
const ACCESS_HELP_WINDOW_MINUTES = 30;
const ACCESS_HELP_PROBLEMS = {
  code: 'El código no funciona',
  door: 'La puerta no abre',
  phone: 'No puedo abrir desde el móvil',
  other: 'Otro problema',
} as const;

const isOpenStatus = (status: string) => status === 'reported' || status === 'investigating';

function canReopen(status: string, closedAt: Date | null): boolean {
  return (
    !isOpenStatus(status) &&
    !!closedAt &&
    Date.now() - closedAt.getTime() <= PORTAL_INCIDENT_REOPEN_DAYS * 24 * HOUR
  );
}
const HOUR = 3_600_000;
const filePrefix = (tenantId: string, incidentId: string) => `${tenantId}/incidents/${incidentId}/`;
/** Lo que el inquilino sube al reportar (antes de que exista la incidencia). */
const portalPrefix = (tenantId: string, customerId: string) =>
  `${tenantId}/incidents/portal/${customerId}/`;

@Injectable()
export class IncidentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly notifications: NotificationsService,
    private readonly files: FilesService,
  ) {}

  // --------------------------------------------------------------------------
  // Plazo de respuesta
  // --------------------------------------------------------------------------

  async getResponseHours(tenantId: string): Promise<IncidentResponseHours> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { incidentResponseHours: true },
    });
    return parseIncidentResponseHours(t?.incidentResponseHours);
  }

  async setResponseHours(
    tenantId: string,
    userId: string,
    hours: IncidentResponseHours,
  ): Promise<IncidentResponseHours> {
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: { incidentResponseHours: hours as unknown as Prisma.InputJsonValue },
    });
    await this.audit
      .write({
        tenantId,
        userId,
        action: 'incident.response_hours_changed',
        entityType: 'Tenant',
        entityId: tenantId,
        changes: hours as unknown as Prisma.InputJsonValue,
      })
      .catch(() => undefined);
    return hours;
  }

  private async responseDueAt(
    tenantId: string,
    severity: IncidentSeverityValue,
    from: Date,
  ): Promise<Date> {
    const hours = await this.getResponseHours(tenantId);
    return new Date(from.getTime() + hours[severity] * HOUR);
  }

  /** Primera respuesta del equipo (comentario, cambio de estado o respuesta al inquilino). */
  async markResponded(tenantId: string, incidentId: string): Promise<void> {
    await this.prisma.withTenant(
      (tx) =>
        tx.incident.updateMany({
          where: { id: incidentId, firstResponseAt: null },
          data: { firstResponseAt: new Date() },
        }),
      tenantId,
    );
  }

  // --------------------------------------------------------------------------
  // Fotos y documentos
  // --------------------------------------------------------------------------

  async photoUploadUrl(
    tenantId: string,
    incidentId: string,
    mimeType: string,
    facilityScope?: string[] | null,
  ): Promise<MessageAttachmentUploadDto> {
    await this.findOrThrow(tenantId, incidentId, facilityScope);
    return opsFileUploadUrl(this.files, filePrefix(tenantId, incidentId), mimeType);
  }

  async addPhoto(
    tenantId: string,
    incidentId: string,
    input: AddOpsFileInput,
    facilityScope?: string[] | null,
  ): Promise<IncidentDto> {
    const row = await this.findOrThrow(tenantId, incidentId, facilityScope);
    const photos = await addOpsFile(
      this.files,
      filePrefix(tenantId, incidentId),
      readOpsFiles(row.photos),
      input,
    );
    await this.prisma.withTenant(
      (tx) => tx.incident.update({ where: { id: incidentId }, data: { photos: asJson(photos) } }),
      tenantId,
    );
    return this.detail(tenantId, incidentId, facilityScope);
  }

  async removePhoto(
    tenantId: string,
    incidentId: string,
    fileId: string,
    facilityScope?: string[] | null,
  ): Promise<IncidentDto> {
    const row = await this.findOrThrow(tenantId, incidentId, facilityScope);
    const photos = await removeOpsFile(this.files, readOpsFiles(row.photos), fileId);
    await this.prisma.withTenant(
      (tx) => tx.incident.update({ where: { id: incidentId }, data: { photos: asJson(photos) } }),
      tenantId,
    );
    return this.detail(tenantId, incidentId, facilityScope);
  }

  /** Subida de una foto desde el área de clientes, antes de reportar. */
  portalPhotoUploadUrl(
    tenantId: string,
    customerId: string,
    mimeType: string,
  ): Promise<MessageAttachmentUploadDto> {
    return opsFileUploadUrl(this.files, portalPrefix(tenantId, customerId), mimeType);
  }

  // --------------------------------------------------------------------------
  // Informe
  // --------------------------------------------------------------------------

  async report(
    tenantId: string,
    range: { from: Date; to: Date },
    facilityScope?: string[] | null,
  ): Promise<IncidentReportDto> {
    const facility = optionalFacilityWhere(facilityScope) ?? {};
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findMany({
          where: {
            deletedAt: null,
            createdAt: { gte: range.from, lt: range.to },
            ...facility,
          },
          select: {
            status: true,
            severity: true,
            category: true,
            facilityId: true,
            facility: { select: { name: true } },
            createdAt: true,
            resolvedAt: true,
            responseDueAt: true,
            firstResponseAt: true,
            cost: true,
            insuranceClaimStatus: true,
          },
          take: 10_000,
        }),
      tenantId,
    );
    const isOpen = (s: string) => s === 'reported' || s === 'investigating';
    const group = (key: (r: (typeof rows)[number]) => string, label: (k: string) => string) => {
      const map = new Map<string, IncidentReportRowDto>();
      for (const r of rows) {
        const k = key(r);
        const row = map.get(k) ?? { key: k, label: label(k), count: 0, open: 0 };
        row.count += 1;
        if (isOpen(r.status)) row.open += 1;
        map.set(k, row);
      }
      return [...map.values()].sort((a, b) => b.count - a.count);
    };
    const facilityNames = new Map(
      rows.map((r) => [r.facilityId ?? 'none', r.facility?.name ?? 'Toda la empresa']),
    );
    const resolved = rows.filter((r) => r.resolvedAt);
    // A tiempo o no, solo cuando ya se sabe: respondidas o con el plazo pasado.
    const now = Date.now();
    const withDue = rows.filter(
      (r) => r.responseDueAt && (r.firstResponseAt || r.responseDueAt.getTime() < now),
    );
    const inTime = withDue.filter(
      (r) => r.firstResponseAt && r.firstResponseAt.getTime() <= r.responseDueAt!.getTime(),
    );
    const SEVERITY_LABELS: Record<string, string> = {
      critical: 'Crítica',
      high: 'Alta',
      medium: 'Media',
      low: 'Baja',
    };
    return {
      from: range.from.toISOString().slice(0, 10),
      to: new Date(range.to.getTime() - 1).toISOString().slice(0, 10),
      total: rows.length,
      open: rows.filter((r) => isOpen(r.status)).length,
      resolved: resolved.length,
      avgResolutionHours: resolved.length
        ? Math.round(
            resolved.reduce(
              (sum, r) => sum + (r.resolvedAt!.getTime() - r.createdAt.getTime()),
              0,
            ) /
              resolved.length /
              HOUR,
          )
        : null,
      withinResponsePct: withDue.length ? Math.round((inTime.length / withDue.length) * 100) : null,
      totalCost: Math.round(rows.reduce((sum, r) => sum + Number(r.cost ?? 0), 0) * 100) / 100,
      insuranceClaims: rows.filter((r) => r.insuranceClaimStatus).length,
      byCategory: group(
        (r) => r.category,
        (k) => INCIDENT_CATEGORY_LABELS[k as IncidentCategory] ?? k,
      ),
      bySeverity: group(
        (r) => r.severity,
        (k) => SEVERITY_LABELS[k] ?? k,
      ),
      byFacility: group(
        (r) => r.facilityId ?? 'none',
        (k) => facilityNames.get(k) ?? 'Toda la empresa',
      ),
    };
  }

  /** Aviso a quien se le asigna una incidencia (no si se la asigna uno mismo). */
  private async notifyAssignee(
    tenantId: string,
    actorId: string | null,
    inc: { id: string; title: string; assignedToUserId: string | null; facilityId: string | null },
  ): Promise<void> {
    if (!inc.assignedToUserId || inc.assignedToUserId === actorId) return;
    await this.notifications
      .create(tenantId, {
        type: 'incident.assigned',
        title: 'Te han asignado una incidencia',
        body: inc.title,
        link: `/incidents?incident=${inc.id}`,
        facilityId: inc.facilityId,
        userId: inc.assignedToUserId,
      })
      .catch(() => undefined);
  }

  /** Nº de incidencias abiertas por estado (para los badges del menú), de los locales del usuario. */
  async countOpenByStatus(
    tenantId: string,
    facilityScope?: string[] | null,
  ): Promise<{ reported: number; investigating: number }> {
    const facility = optionalFacilityWhere(facilityScope) ?? {};
    return this.prisma.withTenant(async (tx) => {
      const [reported, investigating] = await Promise.all([
        tx.incident.count({
          where: { tenantId, deletedAt: null, status: 'reported', ...facility },
        }),
        tx.incident.count({
          where: { tenantId, deletedAt: null, status: 'investigating', ...facility },
        }),
      ]);
      return { reported, investigating };
    }, tenantId);
  }

  /**
   * Comprueba el local, el trastero, el inquilino, el contrato y el responsable:
   * que existan, que sean de los locales del usuario y que encajen entre sí
   * (el trastero del local, el contrato del inquilino). Lo que falte se toma del
   * contrato o del trastero.
   */
  private async checkRefs(
    tenantId: string,
    scope: string[] | null | undefined,
    refs: {
      facilityId?: string | null | undefined;
      unitId?: string | null | undefined;
      customerId?: string | null | undefined;
      contractId?: string | null | undefined;
      assignedToUserId?: string | null | undefined;
    },
  ): Promise<{
    facilityId: string | null | undefined;
    unitId: string | null | undefined;
    customerId: string | null | undefined;
  }> {
    let { facilityId, unitId, customerId } = refs;
    await this.prisma.withTenant(async (tx) => {
      if (refs.contractId) {
        const contract = await tx.contract.findFirst({
          where: { id: refs.contractId, deletedAt: null },
          select: { customerId: true, unitId: true, unit: { select: { facilityId: true } } },
        });
        if (!contract) {
          throw new BadRequestException({
            code: 'contract_not_found',
            message: 'Contrato no encontrado',
          });
        }
        if (customerId && contract.customerId !== customerId) {
          throw new BadRequestException({
            code: 'contract_not_for_customer',
            message: 'Ese contrato no es de este inquilino',
          });
        }
        assertFacilityAllowed(scope, contract.unit.facilityId);
        customerId = customerId ?? contract.customerId;
        unitId = unitId ?? contract.unitId;
      }
      if (customerId) {
        const c = await tx.customer.count({ where: { id: customerId, deletedAt: null } });
        if (c === 0) {
          throw new BadRequestException({
            code: 'customer_not_found',
            message: 'Inquilino no encontrado',
          });
        }
      }
      if (unitId) {
        const unit = await tx.unit.findFirst({
          where: { id: unitId },
          select: { facilityId: true },
        });
        if (!unit) {
          throw new BadRequestException({
            code: 'unit_not_found',
            message: 'Trastero no encontrado',
          });
        }
        assertFacilityAllowed(scope, unit.facilityId);
        if (facilityId && unit.facilityId !== facilityId) {
          throw new BadRequestException({
            code: 'unit_not_in_facility',
            message: 'Ese trastero no es del local elegido',
          });
        }
        facilityId = facilityId ?? unit.facilityId;
      }
      if (facilityId) {
        assertFacilityAllowed(scope, facilityId);
        const f = await tx.facility.count({ where: { id: facilityId, deletedAt: null } });
        if (f === 0) {
          throw new BadRequestException({
            code: 'facility_not_found',
            message: 'Local no encontrado',
          });
        }
      }
      if (refs.assignedToUserId) {
        const user = await tx.user.count({
          where: { id: refs.assignedToUserId, isActive: true },
        });
        if (user === 0) {
          throw new BadRequestException({
            code: 'assignee_not_found',
            message: 'La persona elegida no está en el equipo o está desactivada',
          });
        }
      }
    }, tenantId);
    return { facilityId, unitId, customerId };
  }

  async list(tenantId: string, filters: ListFilters): Promise<IncidentDto[]> {
    const where: Prisma.IncidentWhereInput = { deletedAt: null };
    if (filters.status) where.status = filters.status as IncidentStatus;
    if (filters.severity) where.severity = filters.severity as IncidentSeverity;
    const facility = optionalFacilityWhere(filters.facilityScope, filters.facilityId);
    if (!facility) return [];
    Object.assign(where, facility);
    if (filters.unitId) where.unitId = filters.unitId;
    if (filters.customerId) where.customerId = filters.customerId;
    if (filters.contractId) where.contractId = filters.contractId;
    if (filters.assignedToUserId) where.assignedToUserId = filters.assignedToUserId;
    if (filters.search) where.title = insensitiveContains(filters.search);
    if (filters.category) where.category = filters.category;
    if (filters.responseOverdue) {
      where.firstResponseAt = null;
      where.responseDueAt = { lt: new Date() };
      where.status = { in: ['reported', 'investigating'] };
    }
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findMany({
          where,
          include: INCLUDE,
          orderBy: [{ status: 'asc' }, { severity: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          ...(filters.page ? pageArgs(filters.page) : { take: 500 }),
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r as IncidentWithIncludes));
  }

  async detail(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<IncidentDto> {
    const row = await this.findOrThrow(tenantId, id, facilityScope);
    // En la ficha, las fotos con su URL firmada.
    return {
      ...this.toDto(row),
      photos: await opsFilesDto(this.files, readOpsFiles(row.photos)),
    };
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateIncidentInput;
    meta: RequestMeta;
    /** Locales del usuario (null = todos). */
    facilityScope?: string[] | null;
  }): Promise<IncidentDto> {
    const refs = await this.checkRefs(args.tenantId, args.facilityScope, args.input);
    const fromChecklist = checklistOrigin(args.input.metadata);
    const data: Prisma.IncidentUncheckedCreateInput = {
      tenantId: args.tenantId,
      severity: args.input.severity,
      title: args.input.title,
      description: args.input.description || null,
      facilityId: refs.facilityId ?? null,
      unitId: refs.unitId ?? null,
      customerId: refs.customerId ?? null,
      contractId: args.input.contractId ?? null,
      assignedToUserId: args.input.assignedToUserId ?? null,
      reportedByUserId: args.userId,
      visibleToCustomer: !!refs.customerId && args.input.visibleToCustomer === true,
      category: args.input.category ?? 'other',
      responseDueAt: await this.responseDueAt(args.tenantId, args.input.severity, new Date()),
      occurredAt: args.input.occurredAt ? new Date(args.input.occurredAt) : null,
      metadata: args.input.metadata as Prisma.InputJsonValue,
    };
    const created = await this.prisma.withTenant(async (tx) => {
      if (!fromChecklist) return tx.incident.create({ data, include: INCLUDE });
      // Desde un punto de una ronda: una sola incidencia por punto, y el punto la enlaza.
      await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${fromChecklist.taskId}::uuid FOR UPDATE`;
      const task = await tx.task.findFirst({
        where: { id: fromChecklist.taskId, deletedAt: null },
        select: { checklist: true },
      });
      const items = (task?.checklist as ChecklistItemDto[] | null) ?? [];
      const item = items.find((it) => it.id === fromChecklist.itemId);
      if (!item) {
        throw new BadRequestException({
          code: 'checklist_item_not_found',
          message: 'Ese punto de la ronda ya no existe',
        });
      }
      if (item.incidentId) {
        const open = await tx.incident.count({ where: { id: item.incidentId, deletedAt: null } });
        if (open > 0) {
          throw new ConflictException({
            code: 'incident_already_open',
            message: 'Ya hay una incidencia abierta para este punto',
            details: { incidentId: item.incidentId },
          });
        }
      }
      const row = await tx.incident.create({ data, include: INCLUDE });
      await tx.task.update({
        where: { id: fromChecklist.taskId },
        data: {
          checklist: items.map((it) =>
            it.id === fromChecklist.itemId ? { ...it, incidentId: row.id } : it,
          ) as unknown as Prisma.InputJsonValue,
        },
      });
      return row;
    }, args.tenantId);
    await this.writeAudit('incident.created', args, created.id);
    await this.notifyAssignee(args.tenantId, args.userId, created);

    if (HIGH_SEVERITY.includes(created.severity as IncidentSeverityValue)) {
      const dto = this.toDto(created as IncidentWithIncludes);
      const payload: DomainEventPayload = {
        tenantId: args.tenantId,
        entityType: 'incident',
        entityId: created.id,
        recipientEmail: null,
        recipientPhone: null,
        scope: {
          incident: {
            id: dto.id,
            title: dto.title,
            description: dto.description ?? '',
            severity: dto.severity,
            status: dto.status,
            facilityId: dto.facilityId ?? '',
            facilityName: dto.facilityName ?? '',
            unitId: dto.unitId ?? '',
            unitCode: dto.unitCode ?? '',
            customerId: dto.customerId ?? '',
            customerName: dto.customerName ?? '',
            contractId: dto.contractId ?? '',
            contractNumber: dto.contractNumber ?? '',
            assignedToUserId: dto.assignedToUserId ?? '',
            assignedToName: dto.assignedToName ?? '',
            occurredAt: dto.occurredAt ?? '',
            createdAt: dto.createdAt,
          },
          tenant: { id: args.tenantId },
        },
      };
      this.events.emit(DOMAIN_EVENTS.incident_created, payload);
    }

    return this.toDto(created as IncidentWithIncludes);
  }

  /**
   * Alta de incidencia desde el portal del inquilino (sin usuario staff).
   * Siempre notifica al staff (emite `incident_created`).
   */
  async createFromPortal(args: {
    tenantId: string;
    customerId: string;
    input: PortalReportIncidentInput;
    /** Local de la puerta, cuando se avisa desde «No puedo entrar». */
    facilityId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<PortalIncidentDto> {
    const customer = await this.prisma.withTenant(
      (tx) =>
        tx.customer.findFirst({
          where: { id: args.customerId, tenantId: args.tenantId, deletedAt: null },
          select: { customerType: true, firstName: true, lastName: true, companyName: true },
        }),
      args.tenantId,
    );
    if (!customer) {
      throw new NotFoundException({ code: 'customer_not_found', message: 'Cliente no encontrado' });
    }
    const reporter =
      customer.customerType === 'business'
        ? (customer.companyName ?? 'Empresa')
        : [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim() || 'Inquilino';

    // Fotos subidas antes de reportar: de su carpeta y con los bytes declarados.
    let photos: StoredOpsFile[] = [];
    for (const photo of args.input.photos ?? []) {
      photos = await addOpsFile(
        this.files,
        portalPrefix(args.tenantId, args.customerId),
        photos,
        photo,
      );
    }
    const category = args.input.category ?? 'other';
    const severity = URGENT_PORTAL_CATEGORIES.includes(category) ? 'high' : 'medium';
    const responseDueAt = await this.responseDueAt(args.tenantId, severity, new Date());
    const created = await this.prisma.withTenant(async (tx) => {
      // Con un solo trastero (o el que elija), la incidencia va a su local,
      // trastero y contrato; con varios en el mismo local, al menos al local.
      const live = await tx.contract.findMany({
        where: {
          customerId: args.customerId,
          deletedAt: null,
          status: { in: ['active', 'ending'] },
        },
        select: { id: true, unitId: true, unit: { select: { facilityId: true } } },
        take: 20,
      });
      let chosen = live.length === 1 ? live[0]! : null;
      if (args.input.contractId) {
        chosen = live.find((c) => c.id === args.input.contractId) ?? null;
        if (!chosen) {
          throw new BadRequestException({
            code: 'contract_not_found',
            message: 'Ese trastero no es tuyo',
          });
        }
      }
      const facilities = new Set(live.map((c) => c.unit.facilityId));
      return tx.incident.create({
        data: {
          tenantId: args.tenantId,
          severity,
          title: args.input.title,
          description: args.input.description || null,
          customerId: args.customerId,
          facilityId:
            args.facilityId ??
            chosen?.unit.facilityId ??
            (facilities.size === 1 ? [...facilities][0]! : null),
          // Con un local indicado, el trastero solo si es de ese local.
          unitId:
            !args.facilityId || chosen?.unit.facilityId === args.facilityId
              ? (chosen?.unitId ?? null)
              : null,
          contractId:
            !args.facilityId || chosen?.unit.facilityId === args.facilityId
              ? (chosen?.id ?? null)
              : null,
          ...(args.metadata ? { metadata: args.metadata as Prisma.InputJsonValue } : {}),
          reportedByUserId: null,
          reportedByExternal: `Portal: ${reporter}`,
          visibleToCustomer: true,
          category,
          photos: asJson(photos),
          responseDueAt,
        },
        include: INCLUDE,
      });
    }, args.tenantId);

    const dto = this.toDto(created as IncidentWithIncludes);
    const payload: DomainEventPayload = {
      tenantId: args.tenantId,
      entityType: 'incident',
      entityId: created.id,
      recipientEmail: null,
      recipientPhone: null,
      scope: {
        incident: {
          id: dto.id,
          title: dto.title,
          description: dto.description ?? '',
          severity: dto.severity,
          status: dto.status,
          facilityId: dto.facilityId ?? '',
          facilityName: dto.facilityName ?? '',
          unitId: dto.unitId ?? '',
          unitCode: dto.unitCode ?? '',
          customerId: dto.customerId ?? '',
          customerName: dto.customerName ?? '',
          contractId: dto.contractId ?? '',
          contractNumber: dto.contractNumber ?? '',
          assignedToUserId: dto.assignedToUserId ?? '',
          assignedToName: dto.assignedToName ?? '',
          occurredAt: dto.occurredAt ?? '',
          createdAt: dto.createdAt,
        },
        tenant: { id: args.tenantId },
      },
    };
    this.events.emit(DOMAIN_EVENTS.incident_created, payload);

    return this.toPortalDtoWithFiles(created);
  }

  /** Incidencias reportadas por un inquilino (para su portal). */
  async listForCustomer(tenantId: string, customerId: string): Promise<PortalIncidentDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findMany({
          // Solo las suyas o las que el equipo deja ver (nunca las notas internas).
          where: { tenantId, customerId, deletedAt: null, visibleToCustomer: true },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            title: true,
            description: true,
            status: true,
            severity: true,
            createdAt: true,
            resolution: true,
            resolvedAt: true,
            dismissedAt: true,
            category: true,
            unit: { select: { code: true } },
            photos: true,
            expectedDate: true,
            comments: {
              where: { visibleToCustomer: true, deletedAt: null },
              orderBy: { createdAt: 'asc' },
              select: {
                id: true,
                body: true,
                fromCustomer: true,
                createdAt: true,
                attachments: true,
              },
            },
          },
          take: 100,
        }),
      tenantId,
    );
    return Promise.all(rows.map((r) => this.toPortalDtoWithFiles(r)));
  }

  /** Con las fotos que se adjuntaron, con dirección firmada. */
  private async toPortalDtoWithFiles(
    i: Parameters<IncidentsService['toPortalDto']>[0] & {
      photos?: unknown;
      comments?: {
        id: string;
        body: string;
        fromCustomer: boolean;
        createdAt: Date;
        attachments: unknown;
      }[];
    },
  ): Promise<PortalIncidentDto> {
    return {
      ...this.toPortalDto(i),
      photos: await opsFilesDto(this.files, readOpsFiles(i.photos)),
      comments: await Promise.all(
        (i.comments ?? []).map(async (c) => ({
          id: c.id,
          body: c.body,
          fromCustomer: c.fromCustomer,
          createdAt: c.createdAt.toISOString(),
          photos: await opsFilesDto(this.files, readOpsFiles(c.attachments)),
        })),
      ),
    };
  }

  private async findForCustomer(tenantId: string, customerId: string, id: string) {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findFirst({
          where: { id, customerId, deletedAt: null, visibleToCustomer: true },
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'incident_not_found',
        message: 'Incidencia no encontrada',
      });
    }
    return row;
  }

  private async portalDetail(
    tenantId: string,
    customerId: string,
    id: string,
  ): Promise<PortalIncidentDto> {
    const all = await this.listForCustomer(tenantId, customerId);
    return all.find((i) => i.id === id)!;
  }

  private async addCustomerComment(
    tenantId: string,
    customerId: string,
    incidentId: string,
    body: string,
    photos: AddOpsFileInput[] | undefined,
  ): Promise<void> {
    let files: StoredOpsFile[] = [];
    for (const photo of photos ?? []) {
      files = await addOpsFile(this.files, portalPrefix(tenantId, customerId), files, photo);
    }
    await this.prisma.withTenant(
      (tx) =>
        tx.incidentComment.create({
          data: {
            tenantId,
            incidentId,
            body,
            fromCustomer: true,
            visibleToCustomer: true,
            attachments: asJson(files),
          },
        }),
      tenantId,
    );
  }

  private async notifyCustomerReply(
    tenantId: string,
    incident: { id: string; title: string; facilityId: string | null },
    title: string,
    body: string,
  ): Promise<void> {
    await this.notifications
      .create(tenantId, {
        type: 'incident.customer_reply',
        title,
        body: `${incident.title}: ${body}`.slice(0, 300),
        link: `/incidents?incident=${incident.id}`,
        facilityId: incident.facilityId,
      })
      .catch(() => undefined);
  }

  /** El inquilino escribe en una incidencia abierta. */
  async replyFromPortal(args: {
    tenantId: string;
    customerId: string;
    id: string;
    input: PortalIncidentReplyInput;
  }): Promise<PortalIncidentDto> {
    const row = await this.findForCustomer(args.tenantId, args.customerId, args.id);
    if (!isOpenStatus(row.status)) {
      throw new ConflictException({
        code: 'incident_closed',
        message: 'La incidencia está cerrada. Reábrela si el problema sigue.',
      });
    }
    await this.addCustomerComment(
      args.tenantId,
      args.customerId,
      args.id,
      args.input.body,
      args.input.photos,
    );
    await this.notifyCustomerReply(
      args.tenantId,
      row,
      'Respuesta en una incidencia',
      args.input.body,
    );
    return this.portalDetail(args.tenantId, args.customerId, args.id);
  }

  /** «Sigue pasando»: reabre una incidencia cerrada hace poco. */
  async reopenFromPortal(args: {
    tenantId: string;
    customerId: string;
    id: string;
    input: PortalIncidentReplyInput;
  }): Promise<PortalIncidentDto> {
    const row = await this.findForCustomer(args.tenantId, args.customerId, args.id);
    if (!canReopen(row.status, row.resolvedAt ?? row.dismissedAt)) {
      throw new ConflictException({
        code: 'incident_not_reopenable',
        message: 'Esta incidencia ya no se puede reabrir. Crea una nueva.',
      });
    }
    const responseDueAt = await this.responseDueAt(args.tenantId, row.severity, new Date());
    const moved = await this.prisma.withTenant(
      (tx) =>
        tx.incident.updateMany({
          where: { id: args.id, status: row.status },
          data: {
            status: 'reported',
            resolvedAt: null,
            dismissedAt: null,
            resolution: null,
            expectedDate: null,
            firstResponseAt: null,
            responseDueAt,
          },
        }),
      args.tenantId,
    );
    if (moved.count === 0) {
      throw new ConflictException({
        code: 'incident_changed',
        message: 'La incidencia acaba de cambiar: vuelve a abrirla',
      });
    }
    // Lo que se le contestó al cerrarla queda en la conversación.
    if (row.resolution) {
      await this.prisma.withTenant(
        (tx) =>
          tx.incidentComment.create({
            data: {
              tenantId: args.tenantId,
              incidentId: args.id,
              body: row.resolution!,
              visibleToCustomer: true,
              createdAt: row.resolvedAt ?? row.dismissedAt ?? new Date(),
            },
          }),
        args.tenantId,
      );
    }
    await this.addCustomerComment(
      args.tenantId,
      args.customerId,
      args.id,
      args.input.body,
      args.input.photos,
    );
    await this.notifyCustomerReply(args.tenantId, row, 'Incidencia reabierta', args.input.body);
    return this.portalDetail(args.tenantId, args.customerId, args.id);
  }

  /** «No puedo entrar»: una incidencia urgente con la puerta y lo que pasa. */
  async accessHelp(args: {
    tenantId: string;
    customerId: string;
    problem: keyof typeof ACCESS_HELP_PROBLEMS;
    note?: string | undefined;
    door?: { name: string; facilityId: string } | undefined;
  }): Promise<PortalIncidentDto> {
    const problem = ACCESS_HELP_PROBLEMS[args.problem];
    const title = (args.door ? `No puedo entrar: ${args.door.name}` : 'No puedo entrar').slice(
      0,
      160,
    );
    const body = [problem, args.note].filter(Boolean).join('. ');
    const since = new Date(Date.now() - ACCESS_HELP_WINDOW_MINUTES * 60_000);
    const recent = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findFirst({
          where: {
            customerId: args.customerId,
            deletedAt: null,
            status: { in: ['reported', 'investigating'] },
            createdAt: { gte: since },
            metadata: { path: ['source'], equals: 'access_help' },
          },
          orderBy: { createdAt: 'desc' },
        }),
      args.tenantId,
    );
    if (recent) {
      await this.addCustomerComment(args.tenantId, args.customerId, recent.id, body, undefined);
      await this.notifyCustomerReply(args.tenantId, recent, 'Sigue sin poder entrar', body);
      return this.portalDetail(args.tenantId, args.customerId, recent.id);
    }
    return this.createFromPortal({
      tenantId: args.tenantId,
      customerId: args.customerId,
      input: { title, description: body, category: 'access' },
      ...(args.door ? { facilityId: args.door.facilityId } : {}),
      metadata: { source: 'access_help', problem: args.problem },
    });
  }

  /** Problemas generales avisados en los locales donde el inquilino tiene trastero. */
  async facilityNotices(tenantId: string, customerId: string): Promise<PortalFacilityNoticeDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findMany({
          where: {
            deletedAt: null,
            status: { in: ['reported', 'investigating'] },
            facilityNotice: { not: null },
            facility: {
              deletedAt: null,
              units: {
                some: {
                  contracts: {
                    some: {
                      customerId,
                      deletedAt: null,
                      status: { in: ['active', 'ending'] },
                    },
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            facilityNotice: true,
            createdAt: true,
            expectedDate: true,
            facility: { select: { name: true } },
          },
          take: 10,
        }),
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      facilityName: r.facility?.name ?? '',
      text: r.facilityNotice!,
      createdAt: r.createdAt.toISOString(),
      expectedDate: r.expectedDate?.toISOString().slice(0, 10) ?? null,
    }));
  }

  private toPortalDto(i: {
    id: string;
    title: string;
    description: string | null;
    status: string;
    severity: string;
    createdAt: Date;
    resolution?: string | null;
    resolvedAt?: Date | null;
    dismissedAt?: Date | null;
    category?: string;
    unit?: { code: string } | null;
    expectedDate?: Date | null;
  }): PortalIncidentDto {
    const closed = i.status === 'resolved' || i.status === 'dismissed';
    return {
      id: i.id,
      title: i.title,
      description: i.description,
      status: i.status,
      severity: i.severity,
      createdAt: i.createdAt.toISOString(),
      resolution: closed ? (i.resolution ?? null) : null,
      closedAt: closed ? ((i.resolvedAt ?? i.dismissedAt)?.toISOString() ?? null) : null,
      category: i.category ?? 'other',
      unitCode: i.unit?.code ?? null,
      photos: [],
      comments: [],
      expectedDate: closed ? null : (i.expectedDate?.toISOString().slice(0, 10) ?? null),
      canReopen: canReopen(i.status, i.resolvedAt ?? i.dismissedAt ?? null),
    };
  }

  async update(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: UpdateIncidentInput;
    meta: RequestMeta;
    /** Locales del usuario (null = todos). */
    facilityScope?: string[] | null;
  }): Promise<IncidentDto> {
    const before = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    const pick = <K extends 'facilityId' | 'unitId' | 'customerId' | 'contractId'>(k: K) =>
      args.input[k] !== undefined ? args.input[k] : before[k];
    const refs = await this.checkRefs(args.tenantId, args.facilityScope, {
      facilityId: pick('facilityId'),
      unitId: pick('unitId'),
      customerId: pick('customerId'),
      contractId: pick('contractId'),
      assignedToUserId: args.input.assignedToUserId,
    });
    const data: Prisma.IncidentUncheckedUpdateInput = {};
    if (args.input.severity !== undefined) data.severity = args.input.severity;
    if (args.input.title !== undefined) data.title = args.input.title;
    if (args.input.description !== undefined) data.description = args.input.description || null;
    if (refs.facilityId !== before.facilityId) data.facilityId = refs.facilityId ?? null;
    if (refs.unitId !== before.unitId) data.unitId = refs.unitId ?? null;
    if (refs.customerId !== before.customerId) data.customerId = refs.customerId ?? null;
    if (args.input.contractId !== undefined) data.contractId = args.input.contractId ?? null;
    if (args.input.visibleToCustomer !== undefined) {
      data.visibleToCustomer = !!(refs.customerId ?? null) && args.input.visibleToCustomer;
    } else if (!refs.customerId && before.visibleToCustomer) {
      data.visibleToCustomer = false;
    }
    if (args.input.assignedToUserId !== undefined)
      data.assignedToUserId = args.input.assignedToUserId ?? null;
    if (args.input.occurredAt !== undefined)
      data.occurredAt = args.input.occurredAt ? new Date(args.input.occurredAt) : null;
    if (args.input.metadata !== undefined)
      data.metadata = args.input.metadata as Prisma.InputJsonValue;
    if (args.input.category !== undefined) data.category = args.input.category;
    if (args.input.expectedDate !== undefined)
      data.expectedDate = args.input.expectedDate ? new Date(args.input.expectedDate) : null;
    if (args.input.facilityNotice !== undefined) {
      const notice = args.input.facilityNotice?.trim() || null;
      const facilityId =
        args.input.facilityId !== undefined ? args.input.facilityId : before.facilityId;
      if (notice && !facilityId) {
        throw new BadRequestException({
          code: 'facility_required',
          message: 'Elige el local para avisar a sus inquilinos',
        });
      }
      data.facilityNotice = notice;
    }
    if (args.input.cost !== undefined) data.cost = args.input.cost;
    if (args.input.insuranceClaimStatus !== undefined)
      data.insuranceClaimStatus = args.input.insuranceClaimStatus;
    if (args.input.insuranceClaimRef !== undefined)
      data.insuranceClaimRef = args.input.insuranceClaimRef?.trim() || null;
    if (args.input.insuranceClaimAmount !== undefined)
      data.insuranceClaimAmount = args.input.insuranceClaimAmount;
    // Otra gravedad sin haber respondido: otro plazo, contado desde que se reportó.
    if (
      args.input.severity !== undefined &&
      args.input.severity !== before.severity &&
      !before.firstResponseAt
    ) {
      data.responseDueAt = await this.responseDueAt(
        args.tenantId,
        args.input.severity,
        before.createdAt,
      );
    }
    const updated = await this.prisma.withTenant(
      (tx) => tx.incident.update({ where: { id: args.id }, data, include: INCLUDE }),
      args.tenantId,
    );
    await this.writeAudit('incident.updated', args, args.id);
    if (updated.assignedToUserId !== before.assignedToUserId) {
      await this.notifyAssignee(args.tenantId, args.userId, updated);
    }
    return this.toDto(updated as IncidentWithIncludes);
  }

  async transition(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: TransitionIncidentInput;
    meta: RequestMeta;
    /** Locales del usuario (null = todos). */
    facilityScope?: string[] | null;
  }): Promise<IncidentDto> {
    const existing = await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    const allowed = ALLOWED_TRANSITIONS[existing.status as IncidentStatusValue];
    if (!allowed.includes(args.input.status)) {
      throw new ConflictException({
        code: 'invalid_incident_transition',
        message: `No se puede pasar de ${existing.status} a ${args.input.status}`,
      });
    }
    const closing = args.input.status === 'resolved' || args.input.status === 'dismissed';
    if (closing && !args.input.resolution?.trim()) {
      throw new BadRequestException({
        code: 'resolution_required',
        message:
          args.input.status === 'resolved'
            ? 'Escribe qué se ha hecho'
            : 'Escribe por qué se descarta',
      });
    }
    const data: Prisma.IncidentUncheckedUpdateInput = { status: args.input.status };
    if (args.input.expectedDate) data.expectedDate = new Date(args.input.expectedDate);
    const now = new Date();
    // Moverla cuenta como la primera respuesta del equipo.
    if (args.input.status !== 'reported' && !existing.firstResponseAt) data.firstResponseAt = now;
    if (args.input.status === 'resolved') {
      data.resolvedAt = now;
      if (args.input.resolution) data.resolution = args.input.resolution;
    }
    if (args.input.status === 'dismissed') {
      data.dismissedAt = now;
      if (args.input.resolution) data.resolution = args.input.resolution;
    }
    if (args.input.status === 'reported') {
      // Reabrir: fuera el cierre y lo que se escribió al cerrarla.
      data.resolvedAt = null;
      data.dismissedAt = null;
      data.resolution = null;
    }
    // Cerrada o devuelta a «recibida», la fecha prevista ya no dice nada.
    if (closing || args.input.status === 'reported') data.expectedDate = null;
    const updated = await this.prisma.withTenant(async (tx) => {
      const moved = await tx.incident.updateMany({
        where: { id: args.id, status: existing.status },
        data,
      });
      if (moved.count === 0) {
        throw new ConflictException({
          code: 'incident_changed',
          message: 'La incidencia acaba de cambiar: vuelve a abrirla',
        });
      }
      return tx.incident.findUniqueOrThrow({ where: { id: args.id }, include: INCLUDE });
    }, args.tenantId);
    await this.writeAudit(`incident.${args.input.status}`, args, args.id);
    if (args.input.status === 'investigating' && updated.customerId && updated.visibleToCustomer) {
      const expectedDate = updated.expectedDate?.toISOString().slice(0, 10) ?? null;
      const when = expectedDate ? expectedDate.split('-').reverse().join('/') : null;
      this.events.emit(DOMAIN_EVENTS.incident_resolved, {
        tenantId: args.tenantId,
        customerId: updated.customerId,
        title: 'Estamos con tu incidencia',
        body: `«${updated.title}»${when ? `: prevista para el ${when}` : ''}`,
        en: {
          title: 'We are working on your issue',
          body: `“${updated.title}”${when ? `: expected by ${when}` : ''}`,
        },
        url: '/portal/login',
        incident: { title: updated.title, outcome: 'in_progress', resolution: null, expectedDate },
      } satisfies CustomerNotifyPayload);
    }
    // Cierra el loop: si la incidencia era de un inquilino, avísale por push de
    // la resolución (antes solo se enteraba entrando al portal).
    if (
      (args.input.status === 'resolved' || args.input.status === 'dismissed') &&
      updated.customerId &&
      updated.visibleToCustomer
    ) {
      this.events.emit(DOMAIN_EVENTS.incident_resolved, {
        tenantId: args.tenantId,
        customerId: updated.customerId,
        title: args.input.status === 'resolved' ? 'Incidencia resuelta' : 'Incidencia cerrada',
        body: `Tu incidencia «${updated.title}» se ha ${
          args.input.status === 'resolved' ? 'resuelto' : 'cerrado'
        }.`,
        en: {
          title: args.input.status === 'resolved' ? 'Issue resolved' : 'Issue closed',
          body: `Your issue “${updated.title}” has been ${
            args.input.status === 'resolved' ? 'resolved' : 'closed'
          }.`,
        },
        url: '/portal/login',
        incident: {
          title: updated.title,
          outcome: args.input.status,
          resolution: updated.resolution,
        },
      } satisfies CustomerNotifyPayload);
    }
    return this.toDto(updated as IncidentWithIncludes);
  }

  async remove(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
    /** Locales del usuario (null = todos). */
    facilityScope?: string[] | null;
  }): Promise<void> {
    await this.findOrThrow(args.tenantId, args.id, args.facilityScope);
    await this.prisma.withTenant(
      (tx) => tx.incident.update({ where: { id: args.id }, data: { deletedAt: new Date() } }),
      args.tenantId,
    );
    await this.writeAudit('incident.deleted', args, args.id);
  }

  async listComments(
    tenantId: string,
    incidentId: string,
    facilityScope?: string[] | null,
  ): Promise<IncidentCommentDto[]> {
    await this.findOrThrow(tenantId, incidentId, facilityScope);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.incidentComment.findMany({
          where: { incidentId, deletedAt: null },
          include: { author: { select: { fullName: true } } },
          orderBy: { createdAt: 'asc' },
        }),
      tenantId,
    );
    return Promise.all(rows.map((c) => this.commentToDtoWithFiles(c)));
  }

  async addComment(args: {
    tenantId: string;
    userId: string;
    incidentId: string;
    input: IncidentCommentInput;
    meta: RequestMeta;
    /** Locales del usuario (null = todos). */
    facilityScope?: string[] | null;
  }): Promise<IncidentCommentDto> {
    const incident = await this.findOrThrow(args.tenantId, args.incidentId, args.facilityScope);
    const visible =
      !!args.input.visibleToCustomer && !!incident.customerId && incident.visibleToCustomer;
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.incidentComment.create({
          data: {
            tenantId: args.tenantId,
            incidentId: args.incidentId,
            authorUserId: args.userId,
            body: args.input.body,
            visibleToCustomer: visible,
          },
          include: { author: { select: { fullName: true } } },
        }),
      args.tenantId,
    );
    await this.writeAudit('incident.comment_added', args, args.incidentId);
    await this.markResponded(args.tenantId, args.incidentId);
    if (visible) {
      this.events.emit(DOMAIN_EVENTS.incident_resolved, {
        tenantId: args.tenantId,
        customerId: incident.customerId!,
        title: 'Te hemos contestado en tu incidencia',
        body: `«${incident.title}»`,
        en: { title: 'We replied to your issue', body: `“${incident.title}”` },
        url: '/portal/login',
        incident: { title: incident.title, outcome: 'reply', resolution: args.input.body },
      } satisfies CustomerNotifyPayload);
    }
    return this.commentToDtoWithFiles(created);
  }

  /**
   * Lo que rodea a una incidencia: su trastero, quién lo ha tenido (los últimos
   * contratos) y los últimos accesos del trastero o del inquilino.
   */
  async getContext(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<IncidentContextDto> {
    const inc = await this.findOrThrow(tenantId, id, facilityScope);
    return this.prisma.withTenant(async (tx) => {
      const unit = inc.unitId
        ? await tx.unit.findFirst({
            where: { id: inc.unitId },
            select: { id: true, code: true, status: true, facility: { select: { name: true } } },
          })
        : null;
      const contracts = await tx.contract.findMany({
        where: {
          deletedAt: null,
          ...(inc.unitId
            ? { unitId: inc.unitId }
            : inc.customerId
              ? { customerId: inc.customerId }
              : { id: '00000000-0000-0000-0000-000000000000' }),
        },
        orderBy: { startDate: 'desc' },
        take: 5,
        select: {
          id: true,
          contractNumber: true,
          customerId: true,
          status: true,
          startDate: true,
          endDate: true,
          customer: {
            select: { customerType: true, firstName: true, lastName: true, companyName: true },
          },
        },
      });
      const customerIds = [
        ...new Set(
          [inc.customerId, ...contracts.slice(0, 2).map((c) => c.customerId)].filter(
            (x): x is string => !!x,
          ),
        ),
      ];
      const or: Prisma.AccessLogWhereInput[] = [];
      if (inc.unitId) or.push({ device: { unitId: inc.unitId } });
      if (customerIds.length > 0) or.push({ customerId: { in: customerIds } });
      const logs =
        or.length === 0
          ? []
          : await tx.accessLog.findMany({
              where: { OR: or },
              orderBy: { occurredAt: 'desc' },
              take: 15,
              select: {
                id: true,
                occurredAt: true,
                result: true,
                device: { select: { name: true } },
                customer: {
                  select: {
                    customerType: true,
                    firstName: true,
                    lastName: true,
                    companyName: true,
                  },
                },
              },
            });
      const name = (c: {
        customerType: string;
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
      }) =>
        c.customerType === 'business'
          ? (c.companyName ?? 'Empresa')
          : [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
      return {
        unit: unit
          ? { id: unit.id, code: unit.code, status: unit.status, facilityName: unit.facility.name }
          : null,
        contracts: contracts.map((c) => ({
          id: c.id,
          contractNumber: c.contractNumber,
          customerId: c.customerId,
          customerName: name(c.customer),
          status: c.status,
          startDate: c.startDate.toISOString().slice(0, 10),
          endDate: c.endDate?.toISOString().slice(0, 10) ?? null,
        })),
        accessLogs: logs.map((l) => ({
          id: l.id,
          occurredAt: l.occurredAt.toISOString(),
          result: l.result,
          customerName: l.customer ? name(l.customer) : null,
          deviceName: l.device?.name ?? null,
        })),
      };
    }, tenantId);
  }

  private async findOrThrow(
    tenantId: string,
    id: string,
    facilityScope?: string[] | null,
  ): Promise<IncidentWithIncludes> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.incident.findFirst({
          where: { id, deletedAt: null },
          include: INCLUDE,
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'incident_not_found',
        message: 'Incidencia no encontrada',
      });
    }
    // Alcance por local: lo de un local fuera del suyo no se ve ni se toca
    // (lo de toda la empresa, sin local, sí).
    if (row.facilityId) assertFacilityAllowed(facilityScope, row.facilityId);
    return row as IncidentWithIncludes;
  }

  private async writeAudit(
    action: string,
    args: { tenantId: string; userId: string; meta: RequestMeta },
    entityId: string,
  ): Promise<void> {
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action,
      entityType: 'Incident',
      entityId,
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }

  private resolveCustomerName(customer: IncidentWithIncludes['customer']): string | null {
    if (!customer) return null;
    if (customer.customerType === 'business') {
      return customer.companyName ?? null;
    }
    const parts = [customer.firstName ?? '', customer.lastName ?? '']
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    return parts.length > 0 ? parts.join(' ') : null;
  }

  private toDto(i: IncidentWithIncludes): IncidentDto {
    return {
      id: i.id,
      status: i.status as IncidentStatusValue,
      severity: i.severity as IncidentSeverityValue,
      title: i.title,
      description: i.description,
      facilityId: i.facilityId,
      facilityName: i.facility?.name ?? null,
      unitId: i.unitId,
      unitCode: i.unit?.code ?? null,
      customerId: i.customerId,
      customerName: this.resolveCustomerName(i.customer),
      contractId: i.contractId,
      contractNumber: i.contract?.contractNumber ?? null,
      assignedToUserId: i.assignedToUserId,
      assignedToName: i.assignedTo?.fullName ?? null,
      reportedByUserId: i.reportedByUserId,
      reportedByName: i.reportedBy?.fullName ?? null,
      reportedByExternal: i.reportedByExternal,
      visibleToCustomer: i.visibleToCustomer,
      expectedDate: i.expectedDate?.toISOString().slice(0, 10) ?? null,
      facilityNotice: i.facilityNotice,
      category: (IncidentCategoryEnum.safeParse(i.category).success
        ? i.category
        : 'other') as IncidentCategory,
      photos: readOpsFiles(i.photos).map((f) => ({
        id: f.id,
        filename: f.filename,
        mimeType: f.mimeType,
        createdAt: f.createdAt,
        url: '',
      })),
      responseDueAt: i.responseDueAt?.toISOString() ?? null,
      firstResponseAt: i.firstResponseAt?.toISOString() ?? null,
      responseOverdue:
        !i.firstResponseAt &&
        !!i.responseDueAt &&
        i.responseDueAt.getTime() < Date.now() &&
        (i.status === 'reported' || i.status === 'investigating'),
      cost: i.cost !== null ? Number(i.cost) : null,
      expenseId: i.expenseId,
      insuranceClaimStatus: (i.insuranceClaimStatus as InsuranceClaimStatus | null) ?? null,
      insuranceClaimRef: i.insuranceClaimRef,
      insuranceClaimAmount: i.insuranceClaimAmount !== null ? Number(i.insuranceClaimAmount) : null,
      occurredAt: i.occurredAt?.toISOString() ?? null,
      resolvedAt: i.resolvedAt?.toISOString() ?? null,
      dismissedAt: i.dismissedAt?.toISOString() ?? null,
      resolution: i.resolution,
      metadata: (i.metadata ?? {}) as Record<string, unknown>,
      createdAt: i.createdAt.toISOString(),
      updatedAt: i.updatedAt.toISOString(),
    };
  }

  private async commentToDtoWithFiles(
    c: IncidentComment & { author?: { fullName: string } | null },
  ): Promise<IncidentCommentDto> {
    return {
      visibleToCustomer: c.visibleToCustomer,
      fromCustomer: c.fromCustomer,
      photos: await opsFilesDto(this.files, readOpsFiles(c.attachments)),
      id: c.id,
      incidentId: c.incidentId,
      authorUserId: c.authorUserId,
      authorName: c.author?.fullName ?? null,
      body: c.body,
      createdAt: c.createdAt.toISOString(),
    };
  }
}

/** La incidencia sale de un punto de una ronda (`metadata.source = 'checklist'`). */
function checklistOrigin(
  metadata: Record<string, unknown> | undefined,
): { taskId: string; itemId: string } | null {
  const m = metadata ?? {};
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (m.source !== 'checklist') return null;
  const taskId = typeof m.taskId === 'string' ? m.taskId : '';
  const itemId = typeof m.checklistItemId === 'string' ? m.checklistItemId : '';
  return uuid.test(taskId) && uuid.test(itemId) ? { taskId, itemId } : null;
}
