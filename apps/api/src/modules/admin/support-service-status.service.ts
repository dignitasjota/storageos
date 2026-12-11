import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  DEMO_TENANT_TAG,
  SERVICE_RESOLVED_NOTICE_HOURS,
  serviceBannerShadow,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { PlatformService } from '../platform/platform.service';

import type {
  AdminServiceStatusDto,
  ServiceIncidentDto,
  ServiceIncidentPageDto,
  ServiceStatusBannerSummaryDto,
  ServiceStatusValue,
  TenantServiceStatusDto,
  UpdateServiceStatusInput,
} from '@storageos/shared';

/** Incidencias por página en el historial del panel admin. */
const INCIDENT_PAGE = 20;

const SEVERITY: Record<ServiceStatusValue, number> = { ok: 0, degraded: 1, incident: 2 };

/**
 * Estado del servicio que publica el super admin («todo bien», «funcionamiento
 * degradado» o «incidencia»). Un solo registro global y el historial de
 * incidencias: cada vez que se sale de «todo bien» empieza una y al volver se
 * cierra. Solo puede haber una abierta. Con «degradado» o «incidencia» sale
 * además un banner a todos los tenants (salvo que se pida sin él) que se retira
 * al volver a «todo bien».
 */
@Injectable()
export class SupportServiceStatusService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly platform: PlatformService,
  ) {}

  private async current() {
    const find = () =>
      this.admin.platformServiceStatus.findFirst({ orderBy: { updatedAt: 'desc' } });
    const row = await find();
    if (row) return row;
    // La tabla solo admite una fila: dos primeras lecturas a la vez no crean dos.
    await this.admin.$executeRaw`
      INSERT INTO "platform_service_status" ("status") VALUES ('ok') ON CONFLICT DO NOTHING`;
    return (await find())!;
  }

  /** Lo que ve el negocio en Soporte. La cuenta de demostración, siempre «todo bien». */
  async getForTenant(tenantId: string, now = new Date()): Promise<TenantServiceStatusDto> {
    const [row, tenant] = await Promise.all([
      this.current(),
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { tags: true } }),
    ]);
    const base = {
      status: row.status as ServiceStatusValue,
      message: row.message,
      since: row.since.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
    if (tenant?.tags.includes(DEMO_TENANT_TAG)) {
      return { ...base, status: 'ok', message: null, resolvedAt: null };
    }
    if (base.status !== 'ok') return { ...base, resolvedAt: null };
    const last = await this.admin.platformServiceIncident.findFirst({
      where: {
        resolvedAt: { gte: new Date(now.getTime() - SERVICE_RESOLVED_NOTICE_HOURS * 3_600_000) },
      },
      orderBy: { resolvedAt: 'desc' },
      select: { resolvedAt: true },
    });
    return { ...base, resolvedAt: last?.resolvedAt?.toISOString() ?? null };
  }

  async getForAdmin(): Promise<AdminServiceStatusDto> {
    const [row, history, open] = await Promise.all([
      this.current(),
      this.incidents(),
      this.admin.platformServiceIncident.findFirst({
        where: { resolvedAt: null },
        select: { id: true },
      }),
    ]);
    return {
      status: row.status as ServiceStatusValue,
      message: row.message,
      since: row.since.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      updatedByName: row.updatedByName,
      showBanner: row.status === 'ok' ? true : row.showBanner,
      banner: open ? await this.bannerSummary(open.id) : null,
      incidents: history.items,
      incidentsNextCursor: history.nextCursor,
    };
  }

  /** Historial de incidencias, la más reciente primero. */
  async incidents(cursor?: string): Promise<ServiceIncidentPageDto> {
    const rows = await this.admin.platformServiceIncident.findMany({
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: INCIDENT_PAGE + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, INCIDENT_PAGE);
    return {
      items: page.map(
        (i): ServiceIncidentDto => ({
          id: i.id,
          status: i.status as ServiceIncidentDto['status'],
          message: i.message,
          startedAt: i.startedAt.toISOString(),
          resolvedAt: i.resolvedAt?.toISOString() ?? null,
          createdByName: i.createdByName,
        }),
      ),
      nextCursor: rows.length > INCIDENT_PAGE ? page[page.length - 1]!.id : null,
    };
  }

  /** El banner de la incidencia en curso, con sus cifras (null si se quitó). */
  private async bannerSummary(incidentId: string): Promise<ServiceStatusBannerSummaryDto | null> {
    const banners = await this.platform.listBanners();
    const index = banners.findIndex((b) => b.serviceIncidentId === incidentId);
    const banner = banners[index];
    if (!banner || !banner.live) return null;
    const ahead = banners.slice(0, index).filter((b) => b.live);
    return {
      id: banner.id,
      level: banner.level,
      message: banner.message,
      live: banner.live,
      reach: banner.reach,
      seenUsers: banner.stats.seenUsers,
      seenTenants: banner.stats.seenTenants,
      dismissedCount: banner.dismissedCount,
      shadowedBy: ahead.length
        ? serviceBannerShadow(banner, ahead, await this.platform.bannerAudienceTenants())
        : null,
    };
  }

  async update(
    input: UpdateServiceStatusInput,
    superAdminId: string,
  ): Promise<AdminServiceStatusDto> {
    await this.current();
    const actor = await this.admin.superAdmin.findUnique({
      where: { id: superAdminId },
      select: { fullName: true },
    });
    const next = input.status;
    const message = next === 'ok' ? null : input.message?.trim() || null;
    const actorName = actor?.fullName ?? null;
    const changed = await this.admin.$transaction(async (tx) => {
      // De una en una: sin esto, dos publicaciones a la vez abren dos incidencias.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform_service_status'))`;
      const row = await tx.platformServiceStatus.findFirstOrThrow({
        orderBy: { updatedAt: 'desc' },
      });
      if (input.expectedUpdatedAt && input.expectedUpdatedAt !== row.updatedAt.toISOString()) {
        throw new ConflictException({
          code: 'service_status_changed',
          message: `${row.updatedByName ?? 'Otra persona'} ha cambiado el estado mientras tanto. Revísalo antes de publicar.`,
        });
      }
      const now = new Date();
      const prev = row.status as ServiceStatusValue;
      let open = await tx.platformServiceIncident.findFirst({
        where: { resolvedAt: null },
        orderBy: { startedAt: 'desc' },
      });
      let bannerChanged = false;
      if (open) {
        bannerChanged = await this.applyToIncident(tx, open, next, message, input.showBanner, now);
      } else if (next !== 'ok') {
        open = await tx.platformServiceIncident.create({
          data: { status: next, message, startedAt: now, createdByName: actorName },
        });
        bannerChanged = await this.platform.syncServiceStatusBanner(tx, {
          incidentId: open.id,
          status: next,
          message,
          showBanner: input.showBanner,
          now,
        });
      }
      await tx.platformServiceStatus.update({
        where: { id: row.id },
        data: {
          status: next,
          message,
          // «Desde cuándo»: el inicio de la incidencia (pasar de degradado a
          // incidencia, o al revés, no lo reinicia) o cuándo volvió todo.
          since: next !== 'ok' ? (open?.startedAt ?? now) : prev === 'ok' ? row.since : now,
          updatedByName: actorName,
          // La casilla solo se recuerda mientras dura la incidencia.
          showBanner: next === 'ok' ? true : input.showBanner,
        },
      });
      return bannerChanged || next !== prev || message !== row.message;
    });
    // Los paneles abiertos lo ven al momento (Soporte y el banner).
    if (changed) this.platform.signalBanners();
    return this.getForAdmin();
  }

  /** Actualiza la incidencia abierta (o la cierra) y su banner. */
  private async applyToIncident(
    tx: Prisma.TransactionClient,
    open: { id: string; status: string },
    next: ServiceStatusValue,
    message: string | null,
    showBanner: boolean,
    now: Date,
  ): Promise<boolean> {
    await tx.platformServiceIncident.update({
      where: { id: open.id },
      data:
        next === 'ok'
          ? { resolvedAt: now }
          : {
              // Sigue la misma incidencia: se queda con el peor estado y el último mensaje.
              status:
                SEVERITY[next] > SEVERITY[open.status as ServiceStatusValue] ? next : open.status,
              message,
            },
    });
    return this.platform.syncServiceStatusBanner(tx, {
      incidentId: open.id,
      status: next,
      message,
      showBanner,
      now,
    });
  }
}
