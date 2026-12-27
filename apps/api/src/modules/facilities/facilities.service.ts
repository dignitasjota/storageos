import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  CITY_PAGE_PREFIX,
  coordinatesFromMapsUrl,
  FACILITY_RESTORE_DAYS,
  RESERVED_FACILITY_SLUGS,
} from '@storageos/shared';

import { insensitiveEquals } from '../../common/insensitive-match';
import { tenantHasFeature } from '../../common/tenant-features';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';
import { PlanLimitsService } from '../plan-limits/plan-limits.service';
import { forgetFacilityInWeb } from '../promo-landings/landing-refs';

import type { RequestMeta } from '../auth/auth.service';
import type { ContractStatus, Facility } from '@storageos/database';
import type {
  CreateFacilityInput,
  DeletedFacilityDto,
  FacilityDeleteBlockerDto,
  FacilityDeletePreviewDto,
  FacilityDto,
  FacilityRestoreResultDto,
  OpeningException,
  OpeningHours,
  UpdateFacilityInput,
} from '@storageos/shared';

type FacilityWithStats = Facility & {
  _count?: { units: number };
  units?: Array<{ status: string }>;
  owner?: { legalName: string } | null;
};

const FACILITY_INCLUDE = {
  units: { select: { status: true } },
  owner: { select: { legalName: true } },
} as const;

/** Slug URL-safe a partir de un texto (sin acentos, minúsculas, guiones). */
function slugify(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/**
 * Segmentos reservados por el enrutado público bajo `/s/<tenantSlug>/...` y
 * el dominio propio — un `publicSlug` de facility nunca puede coincidir con
 * ellos o colisionaría con esas rutas. Fuente única en `@storageos/shared`
 * (`RESERVED_FACILITY_SLUGS`, derivada de los mismos prefijos que usa
 * `resolveCustomDomainRoute`), reutilizada aquí para que ambos no diverjan.
 */
const RESERVED_PUBLIC_SLUGS = RESERVED_FACILITY_SLUGS;

/** Tamaño máximo de una foto del local (`RequestFacilityImageUploadSchema`). */
const FACILITY_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const DAY_MS = 86_400_000;

/** Lo que había antes de borrar un local, para poder restaurarlo. */
interface DeletedSnapshot {
  publicSlug: string | null;
  isActive: boolean;
  maintenancePlanIds: string[];
  recurringExpenseIds: string[];
  accessDeviceIds: string[];
  cameraDeviceIds: string[];
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

interface CreateArgs {
  tenantId: string;
  userId: string;
  input: CreateFacilityInput;
  /** Alcance de quien lo crea: si solo ve unos locales, también verá este. */
  facilityScope?: string[] | null;
  meta: RequestMeta;
}

interface UpdateArgs {
  tenantId: string;
  userId: string;
  facilityId: string;
  input: UpdateFacilityInput;
  meta: RequestMeta;
}

interface DeleteArgs {
  tenantId: string;
  userId: string;
  facilityId: string;
  meta: RequestMeta;
}

@Injectable()
export class FacilitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly limits: PlanLimitsService,
    private readonly admin: PrismaAdminService,
  ) {}

  /** Contratos vivos (borrador, activos o en baja) del local sin propietario. */
  private contractsWithoutOwnerWhere(tenantId: string, facilityId: string) {
    return {
      tenantId,
      ownerId: null,
      deletedAt: null,
      status: { in: ['draft', 'active', 'ending'] as ContractStatus[] },
      unit: { facilityId },
    } satisfies Prisma.ContractWhereInput;
  }

  async countContractsWithoutOwner(tenantId: string, facilityId: string): Promise<number> {
    return this.prisma.withTenant(
      (tx) => tx.contract.count({ where: this.contractsWithoutOwnerWhere(tenantId, facilityId) }),
      tenantId,
    );
  }

  /**
   * El contrato copia el propietario del local al crearse; los creados antes
   * de asignárselo (p. ej. importados) se quedan sin él. Esto se lo pone: las
   * facturas que se creen a partir de ahora las emitirá el propietario (las ya
   * creadas no cambian de emisor).
   */
  async applyOwnerToContracts(args: {
    tenantId: string;
    userId: string;
    facilityId: string;
    meta: RequestMeta;
  }): Promise<{ updated: number }> {
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: args.facilityId, tenantId: args.tenantId, deletedAt: null },
          select: { ownerId: true },
        }),
      args.tenantId,
    );
    if (!facility) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
    if (!facility.ownerId) {
      throw new BadRequestException({
        code: 'facility_without_owner',
        message: 'Este local no tiene propietario',
      });
    }
    await this.assertOwner(args.tenantId, facility.ownerId);
    const ownerId = facility.ownerId;
    const res = await this.prisma.withTenant(
      (tx) =>
        tx.contract.updateMany({
          where: this.contractsWithoutOwnerWhere(args.tenantId, args.facilityId),
          data: { ownerId },
        }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.owner_applied_to_contracts',
      entityType: 'Facility',
      entityId: args.facilityId,
      changes: { ownerId, contracts: res.count } as Prisma.InputJsonValue,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return { updated: res.count };
  }

  /**
   * Valida el propietario que se asigna a un local (plan Administrador):
   * exige la funcionalidad y que sea un propietario activo del tenant.
   * Quitarlo (`null`) siempre se permite, también tras bajar de plan.
   */
  private async assertOwner(tenantId: string, ownerId: string | null | undefined): Promise<void> {
    if (!ownerId) return;
    if (!(await tenantHasFeature(this.admin, tenantId, 'multi_owner'))) {
      throw new ForbiddenException({
        code: 'feature_not_in_plan',
        message: 'Varios propietarios no está incluido en tu plan',
        details: { requiredFeature: 'multi_owner' },
      });
    }
    const owner = await this.admin.owner.findFirst({
      where: { id: ownerId, tenantId, isActive: true },
      select: { id: true },
    });
    if (!owner) {
      throw new BadRequestException({ code: 'owner_not_found', message: 'Propietario no válido' });
    }
  }

  /** Un propietario dado de baja o sin el plan no pasa al local copiado. */
  private async ownerForCopy(tenantId: string, ownerId: string | null): Promise<string | null> {
    try {
      await this.assertOwner(tenantId, ownerId);
      return ownerId;
    } catch {
      return null;
    }
  }

  async list(tenantId: string, facilityScope?: string[] | null): Promise<FacilityDto[]> {
    const facilities = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findMany({
          where: { deletedAt: null, ...(facilityScope ? { id: { in: facilityScope } } : {}) },
          orderBy: [{ name: 'asc' }],
          include: FACILITY_INCLUDE,
        }),
      tenantId,
    );
    return facilities.map((f) => this.toDto(f));
  }

  async detail(tenantId: string, facilityId: string): Promise<FacilityDto> {
    const facility = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: facilityId, deletedAt: null },
          include: FACILITY_INCLUDE,
        }),
      tenantId,
    );
    if (!facility) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
    return this.toDto(facility);
  }

  /** Una dirección pública ocupada: reservada por la web o de otro local o landing. */
  private async slugTaken(
    tx: Prisma.TransactionClient,
    tenantId: string,
    candidate: string,
    excludeId?: string,
  ): Promise<boolean> {
    if (RESERVED_PUBLIC_SLUGS.has(candidate) || candidate.startsWith(CITY_PAGE_PREFIX)) return true;
    const [facility, landing] = await Promise.all([
      tx.facility.findFirst({
        where: {
          tenantId,
          publicSlug: candidate,
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
        select: { id: true },
      }),
      // Una landing con dirección corta ya usa `/<candidate>`.
      tx.promoLanding.findFirst({
        where: { tenantId, slug: candidate, shortPath: true },
        select: { id: true },
      }),
    ]);
    return facility != null || landing != null;
  }

  /** Busca un publicSlug libre en el tenant a partir de un base (con sufijo -N). */
  private async freeSlug(
    tx: Prisma.TransactionClient,
    tenantId: string,
    base: string,
    excludeId?: string,
  ): Promise<string | null> {
    if (!base) return null;
    // «Trasteros en Madrid» no puede tapar la página de esa ciudad.
    const root = base.startsWith(CITY_PAGE_PREFIX) ? base.slice(CITY_PAGE_PREFIX.length) : base;
    let candidate = root;
    let n = 1;
    // En la práctica converge en 1-2 iteraciones (slugs duplicados son raros).
    while (await this.slugTaken(tx, tenantId, candidate, excludeId)) {
      n += 1;
      candidate = `${root}-${n}`;
    }
    return candidate;
  }

  /** Dos locales con el mismo nombre se confunden en los listados y al importar. */
  private async assertNameFree(
    tx: Prisma.TransactionClient,
    name: string,
    excludeId?: string,
  ): Promise<void> {
    const clash = await tx.facility.findFirst({
      where: {
        deletedAt: null,
        name: insensitiveEquals(name),
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException({
        code: 'facility_name_taken',
        message: `Ya tienes un local llamado «${name}». Ponle un nombre distinto.`,
      });
    }
  }

  private assertCoordinates(latitude: unknown, longitude: unknown): void {
    if ((latitude == null) !== (longitude == null)) {
      throw new BadRequestException({
        code: 'coordinates_incomplete',
        message: 'Indica la latitud y la longitud, o deja las dos vacías',
      });
    }
  }

  private assertCurfew(enabled: boolean, start?: string | null, end?: string | null): void {
    if (!enabled) return;
    if (!start || !end) {
      throw new BadRequestException({
        code: 'curfew_hours_required',
        message: 'Indica desde qué hora y hasta qué hora se bloquea el acceso',
      });
    }
    if (start === end) {
      throw new BadRequestException({
        code: 'invalid_curfew',
        message: 'El toque de queda tiene que empezar y acabar a horas distintas',
      });
    }
  }

  async create(args: CreateArgs): Promise<FacilityDto> {
    await this.assertOwner(args.tenantId, args.input.ownerId);
    this.assertCoordinates(args.input.latitude, args.input.longitude);
    this.assertCurfew(
      args.input.accessCurfewEnabled ?? false,
      args.input.accessCurfewStart,
      args.input.accessCurfewEnd,
    );
    const facility = await this.prisma.withTenant(async (tx) => {
      // Enforcement del límite de locales (+ add-ons) DENTRO de la tx, con un
      // lock por tenant para que dos altas concurrentes no se salten el tope.
      await this.limits.lockForCreate(tx, args.tenantId, 'facilities');
      const currentFacilities = await tx.facility.count({ where: { deletedAt: null } });
      await this.limits.assertCanCreate(args.tenantId, 'facilities', currentFacilities);
      await this.assertNameFree(tx, args.input.name.trim());
      const slug = await this.freeSlug(
        tx,
        args.tenantId,
        slugify(args.input.publicSlug?.trim() || args.input.name),
      );
      const data: Prisma.FacilityUncheckedCreateInput = {
        tenantId: args.tenantId,
        name: args.input.name.trim(),
        publicSlug: slug,
        address: args.input.address?.trim() || null,
        city: args.input.city?.trim() || null,
        postalCode: args.input.postalCode?.trim() || null,
        country: args.input.country,
        ...(args.input.latitude !== undefined ? { latitude: args.input.latitude } : {}),
        ...(args.input.longitude !== undefined ? { longitude: args.input.longitude } : {}),
        timezone: args.input.timezone,
        ...(args.input.openingHours !== undefined
          ? { openingHours: args.input.openingHours as Prisma.InputJsonValue }
          : {}),
        ...(args.input.openingExceptions !== undefined
          ? { openingExceptions: args.input.openingExceptions as Prisma.InputJsonValue }
          : {}),
        directions: args.input.directions?.trim() || null,
        houseRules: args.input.houseRules?.trim() || null,
        mapsUrl: args.input.mapsUrl?.trim() || null,
        ...(args.input.accessCurfewEnabled !== undefined
          ? { accessCurfewEnabled: args.input.accessCurfewEnabled }
          : {}),
        ...(args.input.accessCurfewStart
          ? { accessCurfewStart: args.input.accessCurfewStart }
          : {}),
        ...(args.input.accessCurfewEnd ? { accessCurfewEnd: args.input.accessCurfewEnd } : {}),
        ...(args.input.features !== undefined
          ? { features: [...new Set(args.input.features)] }
          : {}),
        contactPhone: args.input.contactPhone?.trim() || null,
        contactEmail: args.input.contactEmail?.trim() || null,
        videoUrl: args.input.videoUrl?.trim() || null,
        seoTitle: args.input.seoTitle?.trim() || null,
        seoDescription: args.input.seoDescription?.trim() || null,
        ownerId: args.input.ownerId ?? null,
      };
      const created = await tx.facility.create({ data, include: FACILITY_INCLUDE });
      await this.afterCreate(tx, args, created);
      return created;
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.created',
      entityType: 'Facility',
      entityId: facility.id,
      changes: { name: facility.name },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(facility);
  }

  private async afterCreate(
    tx: Prisma.TransactionClient,
    args: { tenantId: string; userId: string; facilityScope?: string[] | null },
    created: { id: string; publicSlug: string | null },
  ): Promise<void> {
    // Quien solo ve unos locales tiene que ver el que acaba de crear.
    if (args.facilityScope) {
      await tx.userFacility.create({
        data: { tenantId: args.tenantId, userId: args.userId, facilityId: created.id },
      });
    }
    // Su dirección ya no redirige al local que la usó antes.
    if (created.publicSlug) {
      await tx.facilitySlugRedirect.deleteMany({ where: { oldSlug: created.publicSlug } });
    }
  }

  async update(args: UpdateArgs): Promise<FacilityDto> {
    const existing = await this.prisma.withTenant(
      (tx) => tx.facility.findFirst({ where: { id: args.facilityId, deletedAt: null } }),
      args.tenantId,
    );
    if (!existing) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }

    const data: Prisma.FacilityUpdateInput = {};
    const changes: Record<string, unknown> = {};
    const set = <K extends keyof UpdateFacilityInput>(key: K) => {
      const value = args.input[key];
      if (value === undefined) return;
      const cleaned =
        typeof value === 'string' && (value as string).length === 0 ? null : (value as never);
      (data as Record<string, unknown>)[key] = cleaned;
      changes[key] = cleaned;
    };
    set('name');
    set('address');
    set('city');
    set('postalCode');
    set('country');
    set('latitude');
    set('longitude');
    set('timezone');
    set('openingHours');
    if (args.input.openingExceptions !== undefined) {
      const exceptions = [...args.input.openingExceptions].sort((a, b) =>
        a.date.localeCompare(b.date),
      );
      data.openingExceptions = exceptions as Prisma.InputJsonValue;
      changes.openingExceptions = exceptions;
    }
    set('directions');
    set('houseRules');
    set('mapsUrl');
    // Un enlace largo de Google Maps ya trae dónde está: sirve de ubicación del mapa.
    const fromLink = args.input.mapsUrl ? coordinatesFromMapsUrl(args.input.mapsUrl) : null;
    if (
      fromLink &&
      args.input.latitude === undefined &&
      args.input.longitude === undefined &&
      existing.latitude == null
    ) {
      data.latitude = fromLink.latitude;
      data.longitude = fromLink.longitude;
      changes.latitude = fromLink.latitude;
      changes.longitude = fromLink.longitude;
    }
    set('accessCurfewEnabled');
    set('accessCurfewStart');
    set('accessCurfewEnd');
    if (args.input.features !== undefined) {
      const features = [...new Set(args.input.features)];
      data.features = features;
      changes.features = features;
    }
    set('contactPhone');
    set('contactEmail');
    set('videoUrl');
    set('seoTitle');
    set('seoDescription');
    set('isActive');
    // Solo si se tocan: un local antiguo a medias no impide cambiarle otra cosa.
    if (args.input.latitude !== undefined || args.input.longitude !== undefined) {
      this.assertCoordinates(
        args.input.latitude !== undefined ? args.input.latitude : existing.latitude,
        args.input.longitude !== undefined ? args.input.longitude : existing.longitude,
      );
    }
    if (
      args.input.accessCurfewEnabled !== undefined ||
      args.input.accessCurfewStart !== undefined ||
      args.input.accessCurfewEnd !== undefined
    ) {
      this.assertCurfew(
        args.input.accessCurfewEnabled ?? existing.accessCurfewEnabled,
        args.input.accessCurfewStart ?? existing.accessCurfewStart,
        args.input.accessCurfewEnd ?? existing.accessCurfewEnd,
      );
    }
    if (args.input.ownerId !== undefined) {
      await this.assertOwner(args.tenantId, args.input.ownerId);
      data.owner = args.input.ownerId
        ? { connect: { id: args.input.ownerId } }
        : { disconnect: true };
      changes.ownerId = args.input.ownerId;
    }

    const facility = await this.prisma.withTenant(async (tx) => {
      const name = args.input.name?.trim();
      if (name && name.toLowerCase() !== existing.name.toLowerCase()) {
        await this.assertNameFree(tx, name, args.facilityId);
      }
      // publicSlug solo se cambia si se envía explícitamente (no se regenera
      // al renombrar para no romper URLs SEO ya indexadas).
      if (args.input.publicSlug !== undefined) {
        const slug = slugify(args.input.publicSlug);
        if (!slug) {
          throw new BadRequestException({
            code: 'slug_required',
            message: 'La dirección del local en tu web no puede quedar vacía',
          });
        }
        if (slug !== existing.publicSlug) {
          if (await this.slugTaken(tx, args.tenantId, slug, args.facilityId)) {
            const suggestion = await this.freeSlug(tx, args.tenantId, slug, args.facilityId);
            throw new ConflictException({
              code: 'slug_taken',
              message: `La dirección «${slug}» no está disponible. Puedes usar «${suggestion}».`,
              details: { suggestion },
            });
          }
          data.publicSlug = slug;
          changes.publicSlug = slug;
          // La dirección antigua sigue llevando al local; la nueva ya no redirige a nadie.
          await tx.facilitySlugRedirect.deleteMany({ where: { oldSlug: slug } });
          if (existing.publicSlug) {
            await tx.facilitySlugRedirect.upsert({
              where: {
                tenantId_oldSlug: { tenantId: args.tenantId, oldSlug: existing.publicSlug },
              },
              create: {
                tenantId: args.tenantId,
                facilityId: args.facilityId,
                oldSlug: existing.publicSlug,
              },
              update: { facilityId: args.facilityId },
            });
          }
        }
      }
      return tx.facility.update({
        where: { id: args.facilityId },
        data,
        include: FACILITY_INCLUDE,
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.updated',
      entityType: 'Facility',
      entityId: facility.id,
      changes: changes as Prisma.InputJsonValue,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(facility);
  }

  /** Lo que impide borrar un local: tiene que quedar resuelto antes. */
  private async deleteBlockers(
    tx: Prisma.TransactionClient,
    facilityId: string,
  ): Promise<FacilityDeleteBlockerDto[]> {
    const unit = { facilityId };
    const [live, drafts, reservations, moves, waitlist, ceded, gatewayCodes] = await Promise.all([
      tx.contract.count({
        where: { status: { in: ['active', 'ending'] }, deletedAt: null, unit },
      }),
      tx.contract.count({ where: { status: 'draft', deletedAt: null, unit } }),
      tx.reservation.count({ where: { status: { in: ['pending', 'confirmed'] }, unit } }),
      tx.contract.count({
        where: { status: { in: ['active', 'ending'] }, deletedAt: null, scheduledUnit: unit },
      }),
      tx.waitlistEntry.count({ where: { facilityId, status: { in: ['waiting', 'notified'] } } }),
      // Un trastero cedido tiene un código que abre: se termina la cesión antes.
      tx.unitCession.count({ where: { endedAt: null, unit } }),
      // Códigos que el gateway del local tiene en las puertas: borrado el local, el gateway
      // ya no puede conectarse y se quedarían en la controladora abriendo para siempre.
      tx.accessCredentialSync.count({
        where: { hardwareRef: { not: '' }, device: { controller: { gateway: { facilityId } } } },
      }),
    ]);
    const blockers: FacilityDeleteBlockerDto[] = [];
    if (live > 0) {
      blockers.push({
        kind: 'live_contracts',
        count: live,
        label: plural(live, 'contrato en vigor', 'contratos en vigor'),
        href: '/contracts?status=active',
      });
    }
    if (drafts > 0) {
      blockers.push({
        kind: 'draft_contracts',
        count: drafts,
        label: plural(drafts, 'contrato sin firmar', 'contratos sin firmar'),
        href: '/contracts?status=draft',
      });
    }
    if (reservations > 0) {
      blockers.push({
        kind: 'reservations',
        count: reservations,
        label: plural(reservations, 'reserva pendiente', 'reservas pendientes'),
        href: '/reservations',
      });
    }
    if (moves > 0) {
      blockers.push({
        kind: 'scheduled_moves',
        count: moves,
        label: plural(moves, 'traslado programado', 'traslados programados'),
        href: '/contracts?status=active',
      });
    }
    if (waitlist > 0) {
      blockers.push({
        kind: 'waitlist',
        count: waitlist,
        label: plural(waitlist, 'persona en la lista de espera', 'personas en la lista de espera'),
        href: '/waitlist',
      });
    }
    if (ceded > 0) {
      blockers.push({
        kind: 'ceded_units',
        count: ceded,
        label: plural(ceded, 'trastero cedido', 'trasteros cedidos'),
        href: `/units?status=ceded&facilityId=${facilityId}`,
      });
    }
    if (gatewayCodes > 0) {
      blockers.push({
        kind: 'gateway_codes',
        count: gatewayCodes,
        label: `${plural(gatewayCodes, 'código', 'códigos')} en las puertas del gateway (revoca los accesos o desactiva las puertas y espera a que se quiten)`,
        href: '/access/devices',
      });
    }
    return blockers;
  }

  /** Qué pasa si se borra: lo que hay que resolver antes y lo que se apagará. */
  async deletePreview(tenantId: string, facilityId: string): Promise<FacilityDeletePreviewDto> {
    return this.prisma.withTenant(async (tx) => {
      const facility = await tx.facility.findFirst({
        where: { id: facilityId, deletedAt: null },
        select: { _count: { select: { units: true } } },
      });
      if (!facility) {
        throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
      }
      const [blockers, maintenancePlans, recurringExpenses, accessDevices, cameraDevices, users] =
        await Promise.all([
          this.deleteBlockers(tx, facilityId),
          tx.maintenancePlan.count({ where: { facilityId, isActive: true } }),
          tx.recurringExpense.count({ where: { facilityId, active: true } }),
          tx.accessDevice.count({ where: { facilityId, isActive: true } }),
          tx.cameraDevice.count({ where: { facilityId, isActive: true } }),
          tx.user.findMany({
            where: {
              isActive: true,
              role: { not: 'owner' },
              facilities: { some: { facilityId } },
            },
            select: {
              fullName: true,
              facilities: {
                where: { facilityId: { not: facilityId }, facility: { deletedAt: null } },
                select: { id: true },
              },
            },
          }),
        ]);
      return {
        unitsCount: facility._count.units,
        blockers,
        turnsOff: { maintenancePlans, recurringExpenses, accessDevices, cameraDevices },
        usersLeftWithoutFacilities: users
          .filter((u) => u.facilities.length === 0)
          .map((u) => u.fullName),
      };
    }, tenantId);
  }

  async softDelete(args: DeleteArgs): Promise<void> {
    const result = await this.prisma.withTenant(async (tx) => {
      const existing = await tx.facility.findFirst({
        where: { id: args.facilityId, deletedAt: null },
        select: { publicSlug: true, isActive: true, _count: { select: { units: true } } },
      });
      if (!existing) {
        throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
      }
      const blockers = await this.deleteBlockers(tx, args.facilityId);
      if (blockers.length > 0) {
        throw new ConflictException({
          code:
            blockers[0]?.kind === 'live_contracts'
              ? 'facility_has_live_contracts'
              : 'facility_has_pending',
          message: `No se puede borrar: tiene ${blockers.map((b) => b.label).join(', ')}.`,
          details: { blockers },
        });
      }
      // Sin el local no hay nada que revisar ni cobrar, y sus puertas y cámaras
      // dejan de funcionar con el panel.
      const facilityId = args.facilityId;
      const select = { id: true } as const;
      const [plans, expenses, devices, cameras] = await Promise.all([
        tx.maintenancePlan.findMany({ where: { facilityId, isActive: true }, select }),
        tx.recurringExpense.findMany({ where: { facilityId, active: true }, select }),
        tx.accessDevice.findMany({ where: { facilityId, isActive: true }, select }),
        tx.cameraDevice.findMany({ where: { facilityId, isActive: true }, select }),
      ]);
      const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
      const snapshot: DeletedSnapshot = {
        publicSlug: existing.publicSlug,
        isActive: existing.isActive,
        maintenancePlanIds: ids(plans),
        recurringExpenseIds: ids(expenses),
        accessDeviceIds: ids(devices),
        cameraDeviceIds: ids(cameras),
      };
      await Promise.all([
        tx.maintenancePlan.updateMany({
          where: { id: { in: snapshot.maintenancePlanIds } },
          data: { isActive: false },
        }),
        tx.recurringExpense.updateMany({
          where: { id: { in: snapshot.recurringExpenseIds } },
          data: { active: false },
        }),
        tx.accessDevice.updateMany({
          where: { id: { in: snapshot.accessDeviceIds } },
          data: { isActive: false },
        }),
        tx.cameraDevice.updateMany({
          where: { id: { in: snapshot.cameraDeviceIds } },
          data: { isActive: false },
        }),
      ]);
      // Las landings de promoción y las páginas de zona dejan de apuntar a él.
      await forgetFacilityInWeb(tx, args.tenantId, facilityId);
      await tx.facility.update({
        where: { id: facilityId },
        // Libera su dirección pública: un local nuevo con el mismo nombre la usa.
        data: {
          deletedAt: new Date(),
          isActive: false,
          publicSlug: null,
          deletedSnapshot: snapshot as unknown as Prisma.InputJsonValue,
        },
      });
      return {
        unitsCount: existing._count.units,
        maintenancePlans: plans.length,
        recurringExpenses: expenses.length,
        accessDevices: devices.length,
        cameraDevices: cameras.length,
      };
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.deleted',
      entityType: 'Facility',
      entityId: args.facilityId,
      changes: result,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
  }

  /** La papelera: lo borrado que aún se puede restaurar. */
  async listDeleted(
    tenantId: string,
    facilityScope: string[] | null,
  ): Promise<DeletedFacilityDto[]> {
    const limit = new Date(Date.now() - FACILITY_RESTORE_DAYS * DAY_MS);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findMany({
          where: {
            deletedAt: { gte: limit },
            ...(facilityScope ? { id: { in: facilityScope } } : {}),
          },
          orderBy: { deletedAt: 'desc' },
          select: {
            id: true,
            name: true,
            city: true,
            deletedAt: true,
            _count: { select: { units: true } },
          },
        }),
      tenantId,
    );
    return rows.map((f) => ({
      id: f.id,
      name: f.name,
      city: f.city,
      deletedAt: f.deletedAt!.toISOString(),
      daysLeft: Math.max(
        0,
        FACILITY_RESTORE_DAYS - Math.floor((Date.now() - f.deletedAt!.getTime()) / DAY_MS),
      ),
      unitsCount: f._count.units,
    }));
  }

  /** Vuelve a dejar el local como estaba: dirección, puertas, planes y gastos. */
  async restore(args: DeleteArgs): Promise<FacilityRestoreResultDto> {
    const { facility, restored } = await this.prisma.withTenant(async (tx) => {
      await this.limits.lockForCreate(tx, args.tenantId, 'facilities');
      const deleted = await tx.facility.findFirst({
        where: { id: args.facilityId, deletedAt: { not: null } },
      });
      if (!deleted) {
        throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
      }
      if (deleted.deletedAt!.getTime() < Date.now() - FACILITY_RESTORE_DAYS * DAY_MS) {
        throw new ConflictException({
          code: 'facility_restore_expired',
          message: `Este local se borró hace más de ${FACILITY_RESTORE_DAYS} días: ya no se puede restaurar.`,
        });
      }
      const live = await tx.facility.count({ where: { deletedAt: null } });
      await this.limits.assertCanCreate(args.tenantId, 'facilities', live);
      // Sus trasteros vuelven a contar para el límite del plan: los de un
      // local borrado no cuentan, y sin esto se pasaba del tope restaurando.
      await this.limits.lockForCreate(tx, args.tenantId, 'units');
      const [liveUnits, ownUnits] = await Promise.all([
        tx.unit.count({ where: { facility: { deletedAt: null } } }),
        tx.unit.count({ where: { facilityId: args.facilityId } }),
      ]);
      await this.limits
        .assertCanCreate(args.tenantId, 'units', liveUnits, ownUnits)
        .catch((err: unknown) => {
          if (!(err instanceof ForbiddenException)) throw err;
          const body = err.getResponse() as { details?: { limit?: number } };
          throw new ForbiddenException({
            code: 'units_limit_reached',
            message: `Este local tiene ${ownUnits} ${ownUnits === 1 ? 'trastero' : 'trasteros'}: al restaurarlo tendrías ${liveUnits + ownUnits} y tu plan permite ${body.details?.limit ?? '—'}. Borra o mueve trasteros, o amplía el plan, antes de restaurarlo.`,
            details: body.details,
          });
        });
      await this.assertNameFree(tx, deleted.name, args.facilityId);

      const snapshot = (deleted.deletedSnapshot ?? {}) as Partial<DeletedSnapshot>;
      const wanted = snapshot.publicSlug ?? slugify(deleted.name);
      // Si otro local tomó su dirección entretanto, se queda con una libre.
      const slug = (await this.slugTaken(tx, args.tenantId, wanted, args.facilityId))
        ? await this.freeSlug(tx, args.tenantId, wanted, args.facilityId)
        : wanted;
      const [plans, expenses, devices, cameras] = await Promise.all([
        tx.maintenancePlan.updateMany({
          where: { id: { in: snapshot.maintenancePlanIds ?? [] } },
          data: { isActive: true },
        }),
        tx.recurringExpense.updateMany({
          where: { id: { in: snapshot.recurringExpenseIds ?? [] } },
          data: { active: true },
        }),
        tx.accessDevice.updateMany({
          where: { id: { in: snapshot.accessDeviceIds ?? [] } },
          data: { isActive: true },
        }),
        tx.cameraDevice.updateMany({
          where: { id: { in: snapshot.cameraDeviceIds ?? [] } },
          data: { isActive: true },
        }),
      ]);
      if (slug) await tx.facilitySlugRedirect.deleteMany({ where: { oldSlug: slug } });
      const updated = await tx.facility.update({
        where: { id: args.facilityId },
        data: {
          deletedAt: null,
          deletedSnapshot: Prisma.DbNull,
          isActive: snapshot.isActive ?? true,
          publicSlug: slug,
        },
        include: FACILITY_INCLUDE,
      });
      return {
        facility: updated,
        restored: {
          maintenancePlans: plans.count,
          recurringExpenses: expenses.count,
          accessDevices: devices.count,
          cameraDevices: cameras.count,
        },
      };
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.restored',
      entityType: 'Facility',
      entityId: args.facilityId,
      changes: restored,
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return { facility: this.toDto(facility), restored };
  }

  /**
   * Otro local con la misma forma de trabajar: horario, toque de queda,
   * características, contacto, propietario y plantas. No copia lo que es de cada
   * sitio: dirección, fotos, planos ni trasteros.
   */
  async duplicate(args: {
    tenantId: string;
    userId: string;
    facilityId: string;
    name: string;
    facilityScope?: string[] | null;
    meta: RequestMeta;
  }): Promise<FacilityDto> {
    const facility = await this.prisma.withTenant(async (tx) => {
      await this.limits.lockForCreate(tx, args.tenantId, 'facilities');
      const source = await tx.facility.findFirst({
        where: { id: args.facilityId, deletedAt: null },
        include: { floors: { select: { name: true, floorNumber: true, isDefault: true } } },
      });
      if (!source) {
        throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
      }
      const live = await tx.facility.count({ where: { deletedAt: null } });
      await this.limits.assertCanCreate(args.tenantId, 'facilities', live);
      const name = args.name.trim();
      await this.assertNameFree(tx, name);
      const created = await tx.facility.create({
        data: {
          tenantId: args.tenantId,
          name,
          publicSlug: await this.freeSlug(tx, args.tenantId, slugify(name)),
          city: source.city,
          country: source.country,
          timezone: source.timezone,
          openingHours: source.openingHours as Prisma.InputJsonValue,
          openingExceptions: source.openingExceptions as Prisma.InputJsonValue,
          accessCurfewEnabled: source.accessCurfewEnabled,
          accessCurfewStart: source.accessCurfewStart,
          accessCurfewEnd: source.accessCurfewEnd,
          pricingPositioningPct: source.pricingPositioningPct,
          features: source.features,
          contactPhone: source.contactPhone,
          contactEmail: source.contactEmail,
          ownerId: await this.ownerForCopy(args.tenantId, source.ownerId),
        },
        include: FACILITY_INCLUDE,
      });
      if (source.floors.length > 0) {
        await tx.facilityFloor.createMany({
          data: source.floors.map((f) => ({
            facilityId: created.id,
            name: f.name,
            floorNumber: f.floorNumber,
            isDefault: f.isDefault,
          })),
        });
      }
      await this.afterCreate(tx, args, created);
      return created;
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.duplicated',
      entityType: 'Facility',
      entityId: facility.id,
      changes: { name: facility.name, duplicatedFrom: args.facilityId },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(facility);
  }

  // -------------------------------------------------------------------
  // Imágenes (landing pública)
  // -------------------------------------------------------------------

  async requestImageUploadUrl(args: {
    tenantId: string;
    facilityId: string;
    mimeType: string;
    sizeBytes: number;
  }): Promise<{
    uploadUrl: string;
    formFields: Record<string, string> | null;
    key: string;
    expiresIn: number;
  }> {
    await this.requireFacility(args.tenantId, args.facilityId);
    const key = this.files.buildFacilityImageKey(args.tenantId, args.facilityId, args.mimeType);
    const { uploadUrl, expiresIn, formFields } = await this.files.getPresignedUpload({
      bucket: 'public',
      key,
      contentType: args.mimeType,
    });
    return { uploadUrl, formFields, key, expiresIn };
  }

  /** Fija la lista completa de imágenes (añadir/quitar/reordenar) por sus keys. */
  async setImages(args: {
    tenantId: string;
    userId: string;
    facilityId: string;
    images: string[];
    alts?: Record<string, string> | undefined;
    meta: RequestMeta;
  }): Promise<FacilityDto> {
    const before = await this.prisma.withTenant(
      (tx) =>
        tx.facility.findFirst({
          where: { id: args.facilityId, deletedAt: null },
          select: { images: true, imageAlts: true },
        }),
      args.tenantId,
    );
    if (!before) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
    // Seguridad: cada key debe pertenecer a la carpeta de imágenes de ESTE local.
    const prefix = `${args.tenantId}/${args.facilityId}/images/`;
    const invalid = args.images.find((k) => !k.startsWith(prefix));
    if (invalid) {
      throw new NotFoundException({
        code: 'invalid_image_key',
        message: 'Una de las imágenes no pertenece a este local',
      });
    }
    // Bytes reales, no solo el Content-Type declarado al pedir la URL (que la
    // firma no comprueba, ver `FilesService.assertObjectMimeType`). Solo las
    // nuevas: reordenar no vuelve a comprobar las que ya están guardadas.
    const added = args.images.filter((k) => !(before.images ?? []).includes(k));
    for (const key of added) {
      await this.files.assertObjectMimeType(
        'public',
        key,
        ['image/jpeg', 'image/png', 'image/webp'],
        FACILITY_IMAGE_MAX_BYTES,
        { mustExist: true },
      );
    }
    // Sin `alts` se conservan los que había; de las quitadas no queda nada.
    const source = args.alts ?? ((before.imageAlts ?? {}) as Record<string, string>);
    const imageAlts = Object.fromEntries(
      args.images.flatMap((key) => (source[key]?.trim() ? [[key, source[key].trim()]] : [])),
    );
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.facility.update({
          where: { id: args.facilityId },
          data: { images: args.images, imageAlts },
          include: FACILITY_INCLUDE,
        }),
      args.tenantId,
    );
    // Las que se quitan se borran del almacenamiento (best-effort).
    const removed = (before.images ?? []).filter((k) => !args.images.includes(k));
    if (removed.length > 0) {
      await this.files.deleteObjects('public', removed).catch(() => undefined);
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'facility.images_updated',
      entityType: 'Facility',
      entityId: args.facilityId,
      changes: { count: args.images.length },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(updated);
  }

  private async requireFacility(tenantId: string, facilityId: string): Promise<void> {
    const facility = await this.prisma.withTenant(
      (tx) => tx.facility.findFirst({ where: { id: facilityId, deletedAt: null } }),
      tenantId,
    );
    if (!facility) {
      throw new NotFoundException({ code: 'facility_not_found', message: 'Local no encontrado' });
    }
  }

  private toDto(f: FacilityWithStats): FacilityDto {
    const units = f.units ?? [];
    const occupied = units.filter((u) => u.status === 'occupied').length;
    return {
      id: f.id,
      name: f.name,
      publicSlug: f.publicSlug,
      ownerId: f.ownerId,
      ownerName: f.owner?.legalName ?? null,
      address: f.address,
      city: f.city,
      postalCode: f.postalCode,
      country: f.country,
      latitude: f.latitude !== null && f.latitude !== undefined ? Number(f.latitude) : null,
      longitude: f.longitude !== null && f.longitude !== undefined ? Number(f.longitude) : null,
      timezone: f.timezone,
      openingHours: (f.openingHours as OpeningHours) ?? {},
      openingExceptions: (f.openingExceptions as OpeningException[]) ?? [],
      directions: f.directions,
      houseRules: f.houseRules,
      mapsUrl: f.mapsUrl,
      accessCurfewEnabled: f.accessCurfewEnabled,
      accessCurfewStart: f.accessCurfewStart,
      accessCurfewEnd: f.accessCurfewEnd,
      features: f.features ?? [],
      contactPhone: f.contactPhone,
      contactEmail: f.contactEmail,
      images: (f.images ?? []).map((key) => ({
        key,
        url: this.files.buildPublicUrl('public', key),
        alt: ((f.imageAlts ?? {}) as Record<string, string>)[key] ?? null,
      })),
      videoUrl: f.videoUrl,
      seoTitle: f.seoTitle,
      seoDescription: f.seoDescription,
      isActive: f.isActive,
      preOpening: f.preOpening,
      openingDate: f.openingDate ? f.openingDate.toISOString().slice(0, 10) : null,
      preOpeningMaxMonths: f.preOpeningMaxMonths,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
      unitsTotal: units.length,
      unitsOccupied: occupied,
    };
  }
}
