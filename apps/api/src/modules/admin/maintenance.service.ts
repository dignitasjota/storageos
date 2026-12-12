import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type PlatformMaintenance } from '@storageos/database';
import {
  bannerContentChanged,
  maintenanceBanners,
  maintenancePhase,
  PLATFORM_BANNER_AUDIENCE_STATES,
  SERVICE_STATUS_BANNER_LINK,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { PlatformService } from '../platform/platform.service';

import type {
  AdminMaintenanceDto,
  MaintenanceInput,
  PublicMaintenanceDto,
} from '@storageos/shared';

/** Cuántos mantenimientos ya cerrados se siguen enseñando en el panel. */
const CLOSED_SHOWN = 5;
/** Por debajo del banner de una incidencia (100). */
const BANNER_PRIORITY = 90;

/**
 * Mantenimientos programados. Sus dos banners (antes y durante) llevan sus
 * fechas, así que aparecen, cambian y desaparecen solos.
 */
@Injectable()
export class MaintenanceWindowsService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly platform: PlatformService,
  ) {}

  /** Anunciados o en marcha: lo que ven los negocios y la página pública. */
  async visible(now = new Date()): Promise<PublicMaintenanceDto[]> {
    const rows = await this.admin.platformMaintenance.findMany({
      where: { cancelledAt: null, announceFrom: { lte: now }, endsAt: { gt: now } },
      orderBy: { startsAt: 'asc' },
    });
    return rows.map((m) => ({
      message: m.message,
      startsAt: m.startsAt.toISOString(),
      endsAt: m.endsAt.toISOString(),
    }));
  }

  /** Los pendientes (el más cercano primero) y los últimos cerrados. */
  async forAdmin(now = new Date()): Promise<AdminMaintenanceDto[]> {
    const [pending, closed] = await Promise.all([
      this.admin.platformMaintenance.findMany({
        where: { cancelledAt: null, endsAt: { gt: now } },
        orderBy: { startsAt: 'asc' },
      }),
      this.admin.platformMaintenance.findMany({
        where: { OR: [{ cancelledAt: { not: null } }, { endsAt: { lte: now } }] },
        orderBy: { startsAt: 'desc' },
        take: CLOSED_SHOWN,
      }),
    ]);
    return [...pending, ...closed].map((m) => toAdminDto(m, now));
  }

  async create(input: MaintenanceInput, superAdminId: string): Promise<AdminMaintenanceDto> {
    const now = new Date();
    const data = windowData(input);
    assertNotOver(data.endsAt, now);
    const actor = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { fullName: true },
    });
    const row = await this.admin.$transaction(async (tx) => {
      const created = await tx.platformMaintenance.create({
        data: { ...data, createdByName: actor?.fullName ?? null },
      });
      await this.syncBanners(tx, created, now);
      return created;
    });
    this.platform.signalBanners();
    return toAdminDto(row, now);
  }

  async update(id: string, input: MaintenanceInput): Promise<AdminMaintenanceDto> {
    const now = new Date();
    const row = await this.change(id, now, async (_tx, current, phase) => {
      const data = windowData(input);
      assertNotOver(data.endsAt, now);
      if (phase === 'in_progress') {
        if (data.startsAt.getTime() !== current.startsAt.getTime()) {
          throw new BadRequestException({
            code: 'maintenance_started',
            message: 'Ya ha empezado: puedes cambiar el final y el mensaje, no el inicio.',
          });
        }
        data.announceFrom = current.announceFrom;
      }
      return data;
    });
    return toAdminDto(row, now);
  }

  /** Ha acabado antes de lo previsto: los avisos se retiran ya. */
  async finish(id: string): Promise<AdminMaintenanceDto> {
    const now = new Date();
    const row = await this.change(id, now, async (_tx, current, phase) => {
      if (phase !== 'in_progress') {
        throw new BadRequestException({
          code: 'maintenance_not_started',
          message: 'Aún no ha empezado. Si ya no se va a hacer, cancélalo.',
        });
      }
      return { endsAt: new Date(Math.max(now.getTime(), current.startsAt.getTime() + 1)) };
    });
    return toAdminDto(row, new Date(row.endsAt));
  }

  async cancel(id: string): Promise<AdminMaintenanceDto> {
    const now = new Date();
    const row = await this.change(id, now, async (_tx, _current, phase) => {
      if (phase === 'in_progress') {
        throw new BadRequestException({
          code: 'maintenance_started',
          message: 'Ya ha empezado: dalo por terminado.',
        });
      }
      return { cancelledAt: now };
    });
    return toAdminDto(row, now);
  }

  /** Cambia uno que siga abierto y deja sus banners al día. */
  private async change(
    id: string,
    now: Date,
    patch: (
      tx: Prisma.TransactionClient,
      current: PlatformMaintenance,
      phase: ReturnType<typeof maintenancePhase>,
    ) => Promise<Prisma.PlatformMaintenanceUpdateInput>,
  ): Promise<PlatformMaintenance> {
    const row = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform_maintenance'))`;
      const current = await tx.platformMaintenance.findUnique({ where: { id } });
      if (!current) {
        throw new NotFoundException({
          code: 'maintenance_not_found',
          message: 'Mantenimiento no encontrado',
        });
      }
      const phase = maintenancePhase(current, now);
      if (phase === 'done' || phase === 'cancelled') {
        throw new BadRequestException({
          code: 'maintenance_closed',
          message: 'Ese mantenimiento ya está cerrado.',
        });
      }
      const updated = await tx.platformMaintenance.update({
        where: { id },
        data: await patch(tx, current, phase),
      });
      await this.syncBanners(tx, updated, now);
      return updated;
    });
    this.platform.signalBanners();
    return row;
  }

  private async syncBanners(
    tx: Prisma.TransactionClient,
    m: PlatformMaintenance,
    now: Date,
  ): Promise<void> {
    const wanted = m.cancelledAt ? [] : maintenanceBanners(m);
    await tx.platformBanner.deleteMany({
      where: { maintenanceId: m.id, maintenancePhase: { notIn: wanted.map((b) => b.phase) } },
    });
    for (const { phase, ...banner } of wanted) {
      const data = {
        ...banner,
        message: banner.message.slice(0, 500),
        enabled: true,
        dismissible: true,
        linkUrl: SERVICE_STATUS_BANNER_LINK,
        linkLabel: 'Ver el estado',
        plans: [],
        statuses: [...PLATFORM_BANNER_AUDIENCE_STATES],
        priority: BANNER_PRIORITY,
      };
      const key = {
        maintenanceId_maintenancePhase: { maintenanceId: m.id, maintenancePhase: phase },
      };
      const existing = await tx.platformBanner.findUnique({ where: key });
      if (!existing) {
        await tx.platformBanner.create({
          data: {
            ...data,
            source: 'maintenance',
            maintenanceId: m.id,
            maintenancePhase: phase,
            contentUpdatedAt: now,
          },
        });
        continue;
      }
      // Solo un cambio de lo que se lee lo vuelve a enseñar a quien lo cerró.
      await tx.platformBanner.update({
        where: key,
        data: {
          ...data,
          ...(bannerContentChanged(existing, data) ? { contentUpdatedAt: now } : {}),
        },
      });
    }
  }
}

function windowData(input: MaintenanceInput) {
  const startsAt = new Date(input.startsAt);
  return {
    message: input.message,
    startsAt,
    endsAt: new Date(input.endsAt),
    announceFrom: new Date(startsAt.getTime() - input.announceHours * 3_600_000),
  };
}

function assertNotOver(endsAt: Date, now: Date): void {
  if (endsAt <= now) {
    throw new BadRequestException({
      code: 'maintenance_in_past',
      message: 'Esa ventana ya ha pasado.',
    });
  }
}

function toAdminDto(m: PlatformMaintenance, now: Date): AdminMaintenanceDto {
  return {
    id: m.id,
    message: m.message,
    startsAt: m.startsAt.toISOString(),
    endsAt: m.endsAt.toISOString(),
    announceFrom: m.announceFrom.toISOString(),
    announceHours: Math.round((m.startsAt.getTime() - m.announceFrom.getTime()) / 3_600_000),
    phase: maintenancePhase(m, now),
    createdByName: m.createdByName,
  };
}
