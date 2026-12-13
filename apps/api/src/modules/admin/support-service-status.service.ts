import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type PlatformServiceIncidentUpdate } from '@storageos/database';
import {
  DEMO_TENANT_TAG,
  PUBLIC_STATUS_HISTORY_DAYS,
  SERVICE_RESOLVED_NOTICE_HOURS,
  serviceBannerShadow,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { PlatformService } from '../platform/platform.service';

import { MaintenanceWindowsService } from './maintenance.service';
import { ServiceStatusEmailService, type ServiceStatusEmail } from './service-status-email.service';

import type {
  AdminServiceStatusDto,
  CorrectServiceIncidentInput,
  PublicServiceIncidentDto,
  PublicServiceStatusDto,
  ServiceIncidentDto,
  ServiceIncidentPageDto,
  ServiceIncidentUpdateDto,
  ServiceStatusBannerSummaryDto,
  ServiceStatusValue,
  TenantServiceStatusDto,
  UpdateServiceStatusInput,
} from '@storageos/shared';

/** Incidencias por página en el historial del panel admin. */
const INCIDENT_PAGE = 20;

/** Incidencias resueltas que enseña la página pública. */
const PUBLIC_HISTORY_MAX = 20;

const SEVERITY: Record<ServiceStatusValue, number> = { ok: 0, degraded: 1, incident: 2 };

/** La cronología, la más reciente primero. */
const WITH_UPDATES = {
  updates: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
} satisfies Prisma.PlatformServiceIncidentInclude;

type IncidentRow = Prisma.PlatformServiceIncidentGetPayload<{ include: typeof WITH_UPDATES }>;

const toUpdateDto = (u: PlatformServiceIncidentUpdate): ServiceIncidentUpdateDto => ({
  status: u.status as ServiceStatusValue,
  message: u.message,
  at: u.createdAt.toISOString(),
});

const toPublicIncident = (i: IncidentRow): PublicServiceIncidentDto => ({
  status: i.status as PublicServiceIncidentDto['status'],
  startedAt: i.startedAt.toISOString(),
  resolvedAt: i.resolvedAt?.toISOString() ?? null,
  updates: i.updates.map(toUpdateDto),
});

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
    private readonly maintenances: MaintenanceWindowsService,
    private readonly emails: ServiceStatusEmailService,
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
      return {
        ...base,
        status: 'ok',
        message: null,
        resolvedAt: null,
        updates: [],
        maintenances: [],
      };
    }
    const maintenances = await this.maintenances.visible(now);
    const incident = await this.admin.platformServiceIncident.findFirst({
      where:
        base.status === 'ok'
          ? {
              resolvedAt: {
                gte: new Date(now.getTime() - SERVICE_RESOLVED_NOTICE_HOURS * 3_600_000),
              },
            }
          : { resolvedAt: null },
      orderBy: { startedAt: 'desc' },
      include: WITH_UPDATES,
    });
    return {
      ...base,
      resolvedAt: base.status === 'ok' ? (incident?.resolvedAt?.toISOString() ?? null) : null,
      updates: incident?.updates.map(toUpdateDto) ?? [],
      maintenances,
    };
  }

  /** La página pública de estado. */
  async getPublic(now = new Date()): Promise<PublicServiceStatusDto> {
    const [row, open, recent, maintenances] = await Promise.all([
      this.current(),
      this.admin.platformServiceIncident.findFirst({
        where: { resolvedAt: null, isPublic: true },
        include: WITH_UPDATES,
      }),
      this.admin.platformServiceIncident.findMany({
        where: {
          isPublic: true,
          resolvedAt: {
            gte: new Date(now.getTime() - PUBLIC_STATUS_HISTORY_DAYS * 86_400_000),
          },
        },
        orderBy: { startedAt: 'desc' },
        take: PUBLIC_HISTORY_MAX,
        include: WITH_UPDATES,
      }),
      this.maintenances.visible(now),
    ]);
    return {
      status: row.status as ServiceStatusValue,
      message: row.message,
      since: row.since.toISOString(),
      current: open ? toPublicIncident(open) : null,
      recent: recent.map(toPublicIncident),
      maintenances,
    };
  }

  async getForAdmin(): Promise<AdminServiceStatusDto> {
    const [row, history, open, owners, maintenances] = await Promise.all([
      this.current(),
      this.incidents(),
      this.admin.platformServiceIncident.findFirst({
        where: { resolvedAt: null },
        select: { id: true },
      }),
      this.emails.recipients(),
      this.maintenances.forAdmin(),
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
      ownerEmailCount: owners.length,
      maintenances,
    };
  }

  /** Historial de incidencias, la más reciente primero. */
  async incidents(cursor?: string): Promise<ServiceIncidentPageDto> {
    const rows = await this.admin.platformServiceIncident.findMany({
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: INCIDENT_PAGE + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: WITH_UPDATES,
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
          updates: i.updates.map((u) => ({ ...toUpdateDto(u), createdByName: u.createdByName })),
          openedEmailCount: i.openedEmailCount,
          resolvedEmailCount: i.resolvedEmailCount,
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
    const note = next === 'ok' ? input.message?.trim() || null : null;
    const actorName = actor?.fullName ?? null;
    const { changed, mail } = await this.admin.$transaction(async (tx) => {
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
      let mail: ServiceStatusEmail | null = null;
      const addUpdate = (incidentId: string, text: string | null) =>
        tx.platformServiceIncidentUpdate.create({
          data: {
            incidentId,
            status: next,
            message: text,
            createdAt: now,
            createdByName: actorName,
          },
        });
      if (open) {
        if (next === 'ok') {
          await addUpdate(open.id, note);
          mail = {
            incidentId: open.id,
            event: 'resolved',
            status: open.status as ServiceStatusEmail['status'],
            message: note,
          };
        } else if (next !== prev || message !== row.message) {
          await addUpdate(open.id, message);
        }
        bannerChanged = await this.applyToIncident(tx, open, next, message, input.showBanner, now);
      } else if (next !== 'ok') {
        open = await tx.platformServiceIncident.create({
          data: { status: next, message, startedAt: now, createdByName: actorName },
        });
        await addUpdate(open.id, message);
        mail = { incidentId: open.id, event: 'opened', status: next, message };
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
      return { changed: bannerChanged || next !== prev || message !== row.message, mail };
    });
    // Los paneles abiertos lo ven al momento (Soporte y el banner).
    if (changed) this.platform.signalBanners();
    const ownersEmail = input.emailOwners && mail ? await this.emails.send(mail) : undefined;
    return { ...(await this.getForAdmin()), ...(ownersEmail ? { ownersEmail } : {}) };
  }

  /**
   * Corrige las horas de una incidencia (se publicó tarde, o se olvidó darla
   * por resuelta). No reabre ni cierra: eso se hace publicando el estado.
   */
  async correctIncident(
    id: string,
    input: CorrectServiceIncidentInput,
  ): Promise<AdminServiceStatusDto> {
    await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform_service_status'))`;
      const incident = await tx.platformServiceIncident.findUnique({
        where: { id },
        include: { updates: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
      });
      if (!incident) {
        throw new NotFoundException({
          code: 'incident_not_found',
          message: 'Incidencia no encontrada',
        });
      }
      if (input.resolvedAt && !incident.resolvedAt) {
        throw new BadRequestException({
          code: 'incident_open',
          message: 'Sigue abierta: dala por resuelta publicando «todo funciona».',
        });
      }
      const start = input.startedAt ? new Date(input.startedAt) : incident.startedAt;
      const end = input.resolvedAt ? new Date(input.resolvedAt) : incident.resolvedAt;
      const invalid = (message: string) =>
        new BadRequestException({ code: 'invalid_incident_dates', message });
      const limit = Date.now() + 60_000;
      if (start.getTime() > limit || (end && end.getTime() > limit)) {
        throw invalid('Las horas no pueden ser futuras.');
      }
      if (end && end <= start) throw invalid('El final tiene que ser posterior al inicio.');
      const opening = incident.updates.find((u) => u.status !== 'ok');
      const closing = incident.resolvedAt
        ? [...incident.updates].reverse().find((u) => u.status === 'ok')
        : undefined;
      const between = incident.updates.filter((u) => u !== opening && u !== closing);
      if (between.some((u) => u.createdAt < start || (end && u.createdAt > end))) {
        throw invalid('Hay actualizaciones publicadas fuera de esas horas.');
      }
      await tx.platformServiceIncident.update({
        where: { id },
        data: { startedAt: start, resolvedAt: end },
      });
      if (opening) {
        await tx.platformServiceIncidentUpdate.update({
          where: { id: opening.id },
          data: { createdAt: start },
        });
      }
      if (closing && end) {
        await tx.platformServiceIncidentUpdate.update({
          where: { id: closing.id },
          data: { createdAt: end },
        });
      }
      if (!incident.resolvedAt) {
        await tx.platformServiceStatus.updateMany({ data: { since: start } });
      }
    });
    this.platform.signalBanners();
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
