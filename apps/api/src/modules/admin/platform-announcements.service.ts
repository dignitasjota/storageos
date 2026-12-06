import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { insensitiveContains } from '../../common/insensitive-match';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminCommsService, ANNOUNCEMENT_NO_RECIPIENTS } from './admin-comms.service';
import { AdminSegmentService } from './admin-segment.service';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Prisma } from '@storageos/database';
import type {
  AdminBroadcastResultDto,
  AnnouncementPreviewDto,
  AnnouncementPreviewInput,
  AnnouncementSegment,
  PlatformAnnouncementDto,
  PlatformAnnouncementPageDto,
  PlatformAnnouncementStatus,
  SavePlatformAnnouncementInput,
} from '@storageos/shared';

interface ActionMeta {
  superAdminId: string;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

const INCLUDE = {
  createdBy: { select: { fullName: true } },
  scheduledBy: { select: { fullName: true } },
} as const;

type AnnouncementRow = Prisma.PlatformAnnouncementGetPayload<{ include: typeof INCLUDE }>;

interface AnnouncementStats {
  delivered: number;
  bounced: number;
  failed: number;
  pending: number;
  sent: number;
  blocked: number;
  complained: number;
}

const EMPTY_STATS: AnnouncementStats = {
  delivered: 0,
  bounced: 0,
  failed: 0,
  pending: 0,
  sent: 0,
  blocked: 0,
  complained: 0,
};

const STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'];
/** Un «Enviando» sin terminar pasado este tiempo se reanuda solo. */
const STUCK_SENDING_MS = 15 * 60_000;
const PAGE_SIZE = 30;

/**
 * Historial de anuncios del panel admin: borradores, programados y enviados,
 * con sus destinatarios guardados (a quién se envió y qué pasó con cada uno).
 */
@Injectable()
export class PlatformAnnouncementsService {
  private readonly logger = new Logger(PlatformAnnouncementsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly comms: AdminCommsService,
    private readonly segments: AdminSegmentService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  /** Historial por páginas: primero lo que aún no ha salido, después por fecha de envío. */
  async list(
    q: {
      cursor?: string | undefined;
      search?: string | undefined;
      status?: string | undefined;
    } = {},
  ): Promise<PlatformAnnouncementPageDto> {
    const where: Prisma.PlatformAnnouncementWhereInput = {};
    const search = q.search?.trim();
    if (search) where.subject = insensitiveContains(search.slice(0, 100));
    if (q.status) {
      if (!STATUSES.includes(q.status)) {
        throw new BadRequestException({ code: 'invalid_status', message: 'Estado no válido' });
      }
      where.status = q.status;
    }
    const rows = await this.admin.platformAnnouncement.findMany({
      where,
      orderBy: [
        { sentAt: { sort: 'desc', nulls: 'first' } },
        { createdAt: 'desc' },
        { id: 'desc' },
      ],
      take: PAGE_SIZE + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      include: INCLUDE,
    });
    const page = rows.slice(0, PAGE_SIZE);
    const stats = await this.statsFor(page);
    return {
      items: page.map((r) => this.toDto(r, stats.get(r.id))),
      nextCursor: rows.length > PAGE_SIZE ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async get(id: string): Promise<PlatformAnnouncementDto> {
    const row = await this.findOrThrow(id);
    const stats = await this.statsFor([row]);
    return this.toDto(row, stats.get(id));
  }

  async create(input: SavePlatformAnnouncementInput, meta: ActionMeta) {
    const row = await this.admin.platformAnnouncement.create({
      data: { ...this.fields(input), createdById: meta.superAdminId },
      include: INCLUDE,
    });
    await this.trace(meta, 'admin.announcement.created', row.id, { subject: row.subject });
    return this.toDto(row);
  }

  /**
   * Solo los borradores y los programados se editan. Un programado sigue
   * programado a su hora (para pararlo está «Pasar a borrador»).
   */
  async update(id: string, input: SavePlatformAnnouncementInput, meta: ActionMeta) {
    await this.findOrThrow(id);
    const res = await this.admin.platformAnnouncement.updateMany({
      where: { id, status: { in: ['draft', 'scheduled'] } },
      data: { ...this.fields(input), lastError: null },
    });
    if (res.count === 0) await this.throwNotEditable(id);
    await this.trace(meta, 'admin.announcement.updated', id, { subject: input.subject });
    return this.get(id);
  }

  async remove(id: string, meta: ActionMeta): Promise<void> {
    const row = await this.findOrThrow(id);
    const res = await this.admin.platformAnnouncement.deleteMany({
      where: { id, status: { in: ['draft', 'cancelled'] } },
    });
    if (res.count === 0) {
      throw new BadRequestException({
        code: 'announcement_not_deletable',
        message: 'Solo se borran los borradores y los cancelados.',
      });
    }
    await this.trace(meta, 'admin.announcement.deleted', id, { subject: row.subject });
  }

  async duplicate(id: string, meta: ActionMeta) {
    const row = await this.findOrThrow(id);
    const copy = await this.admin.platformAnnouncement.create({
      data: {
        subject: row.subject,
        body: row.body,
        segment: row.segment as Prisma.InputJsonValue,
        commercial: row.commercial,
        createdById: meta.superAdminId,
      },
      include: INCLUDE,
    });
    await this.trace(meta, 'admin.announcement.duplicated', copy.id, { from: id });
    return this.toDto(copy);
  }

  /** Cuántos tenants y correos alcanzaría (sin enviar). */
  async preview(input: AnnouncementPreviewInput): Promise<AnnouncementPreviewDto> {
    const tenants = await this.segments.tenantsFor(input.segment, {
      commercial: input.commercial,
    });
    const recipients = await this.segments.markBlocked(
      await this.segments.recipientsFor(tenants, input.commercial),
    );
    const sendable = recipients.filter((r) => !r.optedOut && !r.blocked);
    const reached = new Set(sendable.map((r) => r.tenantId));
    return {
      tenants: reached.size,
      recipients: sendable.length,
      optedOut: recipients.filter((r) => r.optedOut).length,
      blocked: recipients.filter((r) => !r.optedOut && r.blocked).length,
      sample: tenants
        .filter((t) => reached.has(t.id))
        .slice(0, 10)
        .map((t) => t.name),
    };
  }

  /** Enviar ya (sin fecha) o programarlo. */
  async send(id: string, scheduledFor: string | null, meta: ActionMeta) {
    const row = await this.findOrThrow(id);
    if (scheduledFor) {
      const at = new Date(scheduledFor);
      if (at.getTime() <= Date.now() + 60_000) {
        throw new BadRequestException({
          code: 'invalid_schedule',
          message: 'La fecha de envío debe ser posterior a ahora.',
        });
      }
      const res = await this.admin.platformAnnouncement.updateMany({
        where: { id, status: { in: ['draft', 'scheduled'] } },
        data: {
          status: 'scheduled',
          scheduledFor: at,
          scheduledById: meta.superAdminId || null,
          lastError: null,
        },
      });
      if (res.count === 0) await this.throwNotEditable(id);
      await this.trace(meta, 'admin.announcement.scheduled', id, {
        scheduledFor: at.toISOString(),
      });
      return this.get(id);
    }
    if (row.status !== 'draft' && row.status !== 'scheduled') await this.throwNotEditable(id);
    await this.claimAndDeliver(id, row.status, meta);
    return this.get(id);
  }

  /** Un programado vuelve a borrador (no sale). */
  async unschedule(id: string, meta: ActionMeta) {
    await this.findOrThrow(id);
    const res = await this.admin.platformAnnouncement.updateMany({
      where: { id, status: 'scheduled' },
      data: { status: 'draft', scheduledFor: null, scheduledById: null },
    });
    if (res.count === 0) {
      throw new BadRequestException({
        code: 'announcement_not_scheduled',
        message: 'Este anuncio ya no está programado.',
      });
    }
    await this.trace(meta, 'admin.announcement.unscheduled', id, {});
    return this.get(id);
  }

  async cancel(id: string, meta: ActionMeta) {
    await this.findOrThrow(id);
    const res = await this.admin.platformAnnouncement.updateMany({
      where: { id, status: 'scheduled' },
      data: { status: 'cancelled' },
    });
    if (res.count === 0) {
      throw new BadRequestException({
        code: 'announcement_not_scheduled',
        message: 'Solo se cancela un anuncio programado.',
      });
    }
    await this.trace(meta, 'admin.announcement.cancelled', id, {});
    return this.get(id);
  }

  /**
   * Reenvía solo a los destinatarios guardados cuyo correo falló tras los
   * reintentos de la cola. No mientras quede alguno por salir.
   */
  async resendMissing(id: string, meta: ActionMeta): Promise<AdminBroadcastResultDto> {
    const row = await this.findOrThrow(id);
    if (row.status !== 'sent') {
      throw new BadRequestException({
        code: 'announcement_not_sent',
        message: 'El anuncio aún no se ha enviado.',
      });
    }
    if (!row.recipientsResolvedAt) {
      throw new ConflictException({
        code: 'announcement_untracked',
        message:
          'Este anuncio es anterior al registro de destinatarios: no se sabe a quién le llegó. Si hace falta, duplícalo.',
      });
    }
    const pending = await this.admin.platformAnnouncementRecipient.count({
      where: { announcementId: id, status: 'pending' },
    });
    if (pending > 0) {
      throw new ConflictException({
        code: 'announcement_still_sending',
        message: `Aún quedan ${pending} correos por salir. Espera a que terminen antes de reenviar.`,
      });
    }
    return this.comms.resendFailed(id, meta);
  }

  /** Programados cuya hora ha llegado y envíos que se quedaron a medias (cada 5 minutos). */
  @Cron('*/5 * * * *', { name: 'admin.announcements-scheduled' })
  async handleScheduled(): Promise<void> {
    try {
      await this.runScheduled();
      await this.resumeStuck();
    } catch (err) {
      this.logger.error(`[announcements] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async runScheduled(now = new Date()): Promise<number> {
    const due = await this.admin.platformAnnouncement.findMany({
      where: { status: 'scheduled', scheduledFor: { lte: now } },
      select: { id: true, createdById: true, scheduledById: true },
    });
    let sent = 0;
    for (const a of due) {
      // Sale a nombre de quien lo programó.
      const meta = { superAdminId: a.scheduledById ?? a.createdById ?? '' };
      try {
        if (await this.claimAndDeliver(a.id, 'scheduled', meta)) sent += 1;
      } catch (err) {
        const res = (err as { response?: { code?: string; message?: string } })?.response;
        if (res?.code === ANNOUNCEMENT_NO_RECIPIENTS) {
          // Sin nadie a quien enviarlo: vuelve a borrador con el motivo, sin
          // reintentarlo cada 5 minutos.
          await this.admin.platformAnnouncement.updateMany({
            where: { id: a.id, status: 'scheduled' },
            data: { status: 'draft', lastError: res.message ?? 'Sin destinatarios.' },
          });
          continue;
        }
        this.logger.error(
          `[announcements] ${a.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return sent;
  }

  /**
   * Un anuncio que se quedó en «Enviando» (el proceso se reinició a mitad):
   * con su público ya fijado se terminan de encolar los pendientes (sin
   * duplicar: cada trabajo reserva su destinatario); sin él, no salió nada y
   * vuelve a borrador.
   */
  async resumeStuck(now = new Date()): Promise<number> {
    const stale = new Date(now.getTime() - STUCK_SENDING_MS);
    const staleWhere = { OR: [{ sendingStartedAt: null }, { sendingStartedAt: { lt: stale } }] };
    const stuck = await this.admin.platformAnnouncement.findMany({
      where: { status: 'sending', ...staleWhere },
      select: { id: true, createdById: true, scheduledById: true, recipientsResolvedAt: true },
    });
    let resumed = 0;
    for (const a of stuck) {
      // Una sola réplica lo retoma.
      const claimed = await this.admin.platformAnnouncement.updateMany({
        where: { id: a.id, status: 'sending', ...staleWhere },
        data: { sendingStartedAt: now },
      });
      if (claimed.count === 0) continue;
      if (!a.recipientsResolvedAt) {
        await this.admin.platformAnnouncement.update({
          where: { id: a.id },
          data: {
            status: 'draft',
            sendingStartedAt: null,
            lastError: 'El envío se cortó antes de empezar: no ha salido ningún correo.',
          },
        });
        continue;
      }
      try {
        await this.comms.deliverAnnouncement(a.id, {
          superAdminId: a.scheduledById ?? a.createdById ?? '',
        });
        resumed += 1;
      } catch (err) {
        this.logger.error(
          `[announcements] reanudar ${a.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return resumed;
  }

  /** Reserva el anuncio (sin doble envío entre réplicas o dobles clics) y lo envía. */
  private async claimAndDeliver(id: string, from: string, meta: ActionMeta): Promise<boolean> {
    const claimed = await this.admin.platformAnnouncement.updateMany({
      where: { id, status: from },
      data: { status: 'sending', sendingStartedAt: new Date(), lastError: null },
    });
    if (claimed.count === 0) {
      throw new ConflictException({
        code: 'announcement_busy',
        message: 'Este anuncio ya se está enviando.',
      });
    }
    try {
      await this.comms.deliverAnnouncement(id, meta);
      return true;
    } catch (err) {
      const row = await this.admin.platformAnnouncement.findUnique({
        where: { id },
        select: { recipientsResolvedAt: true },
      });
      // Con el público ya fijado se queda en «Enviando» y se reanuda solo; si
      // no, no ha salido nada y vuelve a como estaba.
      if (!row?.recipientsResolvedAt) {
        await this.admin.platformAnnouncement.updateMany({
          where: { id, status: 'sending' },
          data: { status: from, sendingStartedAt: null },
        });
      }
      throw err;
    }
  }

  private async throwNotEditable(id: string): Promise<never> {
    const row = await this.findOrThrow(id);
    if (row.status === 'sending') {
      throw new ConflictException({
        code: 'announcement_busy',
        message: 'Este anuncio se está enviando ahora mismo.',
      });
    }
    throw new BadRequestException({
      code: 'announcement_not_editable',
      message: 'Un anuncio enviado o cancelado no se puede cambiar; duplícalo.',
    });
  }

  private async findOrThrow(id: string): Promise<AnnouncementRow> {
    const row = await this.admin.platformAnnouncement.findUnique({
      where: { id },
      include: INCLUDE,
    });
    if (!row) {
      throw new NotFoundException({
        code: 'announcement_not_found',
        message: 'Anuncio no encontrado',
      });
    }
    return row;
  }

  private async trace(
    meta: ActionMeta,
    action: string,
    targetId: string,
    changes: Record<string, string>,
  ): Promise<void> {
    await this.audit.record({
      superAdminId: meta.superAdminId || null,
      action,
      targetType: 'platform',
      targetId,
      targetTenantId: null,
      changes,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  private fields(input: SavePlatformAnnouncementInput) {
    return {
      subject: input.subject,
      body: input.body,
      segment: input.segment as unknown as Prisma.InputJsonValue,
      commercial: input.commercial,
    };
  }

  /**
   * Cifras por destinatario. Los anuncios con destinatarios guardados las sacan
   * de ahí (sobreviven a la limpieza del historial de correos); los anteriores,
   * del historial de correos que quede.
   */
  private async statsFor(rows: AnnouncementRow[]): Promise<Map<string, AnnouncementStats>> {
    const out = new Map<string, AnnouncementStats>();
    const cur = (id: string) => {
      const s = out.get(id) ?? { ...EMPTY_STATS };
      out.set(id, s);
      return s;
    };
    const tracked = rows.filter((r) => r.recipientsResolvedAt).map((r) => r.id);
    const legacy = rows.filter((r) => !r.recipientsResolvedAt).map((r) => r.id);
    if (tracked.length) {
      const groups = await this.admin.platformAnnouncementRecipient.groupBy({
        by: ['announcementId', 'status', 'reason', 'delivery'],
        where: { announcementId: { in: tracked } },
        _count: { _all: true },
      });
      for (const g of groups) {
        const s = cur(g.announcementId);
        const n = g._count._all;
        if (g.status === 'pending') s.pending += n;
        else if (g.status === 'failed') s.failed += n;
        else if (g.status === 'skipped' && g.reason === 'blocked') s.blocked += n;
        else if (g.status === 'sent') {
          s.sent += n;
          if (g.delivery === 'delivered' || g.delivery === 'complained') s.delivered += n;
          // La queja de spam llegó tras entregarse: cuenta como entregado y aparte.
          if (g.delivery === 'complained') s.complained += n;
          else if (g.delivery === 'bounced') s.bounced += n;
          else if (g.delivery === 'failed') s.failed += n;
        }
      }
    }
    if (legacy.length) {
      const groups = await this.admin.platformEmailLog.groupBy({
        by: ['announcementId', 'status'],
        where: { announcementId: { in: legacy } },
        _count: { _all: true },
      });
      for (const g of groups) {
        if (!g.announcementId) continue;
        const s = cur(g.announcementId);
        const n = g._count._all;
        if (g.status === 'delivered') s.delivered += n;
        else if (g.status === 'bounced') s.bounced += n;
        else if (g.status === 'suppressed') s.blocked += n;
        else if (g.status === 'failed') s.failed += n;
        if (g.status !== 'failed' && g.status !== 'suppressed') s.sent += n;
      }
      const complaints = await this.admin.platformEmailLog.groupBy({
        by: ['announcementId'],
        where: { announcementId: { in: legacy }, complainedAt: { not: null } },
        _count: { _all: true },
      });
      for (const g of complaints) {
        if (g.announcementId) cur(g.announcementId).complained += g._count._all;
      }
    }
    return out;
  }

  private toDto(r: AnnouncementRow, s: AnnouncementStats = EMPTY_STATS): PlatformAnnouncementDto {
    return {
      id: r.id,
      subject: r.subject,
      body: r.body,
      segment: r.segment as unknown as AnnouncementSegment,
      commercial: r.commercial,
      status: r.status as PlatformAnnouncementStatus,
      scheduledFor: r.scheduledFor?.toISOString() ?? null,
      sentAt: r.sentAt?.toISOString() ?? null,
      tenantsCount: r.tenantsCount,
      recipientsCount: r.recipientsCount,
      optedOutCount: r.optedOutCount,
      ...s,
      tracked: !!r.recipientsResolvedAt,
      lastError: r.lastError,
      createdByName: r.createdBy?.fullName ?? null,
      scheduledByName: r.scheduledBy?.fullName ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }
}
