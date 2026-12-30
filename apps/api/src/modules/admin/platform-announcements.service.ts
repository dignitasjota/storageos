import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  ANNOUNCEMENT_RECIPIENT_FILTERS,
  announcementRecipientStateLabel,
  formatSpainDateTime,
  type AnnouncementRecipientFilter,
} from '@storageos/shared';

import { CSV_BOM, csvCell } from '../../common/csv';
import { insensitiveContains } from '../../common/insensitive-match';
import { assertRecoveryWriteAllowed } from '../../common/recovery/recovery-charge-guard';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminCommsService, ANNOUNCEMENT_NO_RECIPIENTS } from './admin-comms.service';
import { AdminSegmentService } from './admin-segment.service';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Prisma } from '@storageos/database';
import type {
  AdminBroadcastResultDto,
  AnnouncementAudienceDto,
  AnnouncementPreviewDto,
  AnnouncementPreviewInput,
  AnnouncementRecipientDto,
  AnnouncementRecipientsPageDto,
  AnnouncementSegment,
  AnnouncementTestSendInput,
  AnnouncementTestSendResultDto,
  PlatformAnnouncementOrigin,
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
const ORIGINS = ['campaign', 'direct'];
const RECIPIENTS_PAGE_SIZE = 50;
const RECIPIENTS_CSV_MAX = 20_000;

/** Condición de cada filtro de la lista de destinatarios (las mismas reglas que las cifras). */
function recipientFilterWhere(
  filter: AnnouncementRecipientFilter,
): Prisma.PlatformAnnouncementRecipientWhereInput {
  switch (filter) {
    case 'pending':
      return { status: 'pending' };
    case 'sent':
      return { status: 'sent' };
    case 'delivered':
      return { status: 'sent', delivery: { in: ['delivered', 'complained'] } };
    case 'bounced':
      return { status: 'sent', delivery: 'bounced' };
    case 'complained':
      return { status: 'sent', delivery: 'complained' };
    case 'failed':
      return { OR: [{ status: 'failed' }, { status: 'sent', delivery: 'failed' }] };
    case 'opted_out':
      return { status: 'skipped', reason: 'opted_out' };
    case 'blocked':
      return { status: 'skipped', reason: 'blocked' };
    default:
      return {};
  }
}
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
      /** campaign (Anuncios) o direct (mensajes uno a uno); sin él, todos. */
      origin?: string | undefined;
    } = {},
  ): Promise<PlatformAnnouncementPageDto> {
    const where: Prisma.PlatformAnnouncementWhereInput = {};
    if (q.origin) {
      if (!ORIGINS.includes(q.origin)) {
        throw new BadRequestException({ code: 'invalid_origin', message: 'Origen no válido' });
      }
      where.origin = q.origin;
    }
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

  /** Cuántos tenants y correos alcanzaría (sin enviar) y cuántos se quedan fuera y por qué. */
  async preview(input: AnnouncementPreviewInput): Promise<AnnouncementPreviewDto> {
    const audience = await this.describeAudience(input);
    const reached = new Set(audience.recipients.map((r) => r.tenantId));
    const count = (reason: string) => audience.excluded.filter((e) => e.reason === reason).length;
    return {
      tenants: reached.size,
      recipients: audience.recipients.length,
      optedOut: count('opted_out'),
      blocked: count('blocked'),
      demo: count('demo'),
      exempt: count('exempt'),
      notActivated: count('not_activated'),
      noRecipient: count('no_recipient'),
      sample: [
        ...new Map(audience.recipients.map((r) => [r.tenantId, r.tenantName])).values(),
      ].slice(0, 10),
    };
  }

  /**
   * «Ver a quién»: la lista completa del público antes de enviar, con quien no
   * lo recibiría y por qué (de baja, bloqueado, sin activar, demo, exenta).
   * Las mismas reglas que el envío.
   */
  async describeAudience(input: AnnouncementPreviewInput): Promise<AnnouncementAudienceDto> {
    const { tenants, excluded } = await this.segments.resolveTenants(input.segment, {
      commercial: input.commercial,
      ...(input.payingOnly ? { payingOnly: true } : {}),
    });
    const { recipients: found, unreachable } = await this.segments.recipientsWithExclusions(
      tenants,
      input.commercial,
    );
    const recipients = await this.segments.markBlocked(found);
    const out: AnnouncementAudienceDto = { recipients: [], excluded: [] };
    for (const e of excluded) {
      out.excluded.push({
        tenantId: e.id,
        tenantName: e.name,
        email: null,
        fullName: null,
        reason: e.reason,
        detail: null,
      });
    }
    for (const u of unreachable) {
      out.excluded.push({
        tenantId: u.tenantId,
        tenantName: u.tenantName,
        email: null,
        fullName: null,
        reason: u.reason,
        detail: null,
      });
    }
    for (const r of recipients) {
      if (r.optedOut || r.blocked) {
        out.excluded.push({
          tenantId: r.tenantId,
          tenantName: r.tenantName,
          email: r.email,
          fullName: r.fullName,
          reason: r.optedOut ? 'opted_out' : 'blocked',
          detail: r.optedOut ? null : (r.blocked ?? null),
        });
      } else {
        out.recipients.push({
          tenantId: r.tenantId,
          tenantName: r.tenantName,
          email: r.email,
          fullName: r.fullName,
        });
      }
    }
    return out;
  }

  /**
   * «Enviarme una prueba»: el correo con los datos del primer destinatario real
   * del público (o unos de ejemplo), al email del super admin que lo pide.
   */
  async testSend(
    input: AnnouncementTestSendInput,
    meta: ActionMeta,
  ): Promise<AnnouncementTestSendResultDto> {
    assertRecoveryWriteAllowed('enviar la prueba de un anuncio');
    const me = await this.admin.superAdmin.findUnique({
      where: { id: meta.superAdminId },
      select: { email: true, fullName: true },
    });
    if (!me) {
      throw new NotFoundException({
        code: 'super_admin_not_found',
        message: 'No se encuentra tu cuenta',
      });
    }
    let sample: { tenantName: string; fullName: string | null } | null = null;
    if (input.segment) {
      const audience = await this.describeAudience({
        segment: input.segment,
        commercial: input.commercial,
      });
      const first = audience.recipients[0];
      if (first) sample = { tenantName: first.tenantName, fullName: first.fullName };
    }
    const res = await this.comms.sendAnnouncementTest({
      to: me.email,
      subject: input.subject,
      body: input.body,
      commercial: input.commercial,
      sample: sample ?? { tenantName: 'Trasteros Ejemplo', fullName: me.fullName },
    });
    if (res.suppressed) {
      throw new ConflictException({
        code: 'test_address_blocked',
        message: `Tu dirección está bloqueada para los envíos (${res.suppressed}). Revísala en «Correos enviados».`,
      });
    }
    await this.audit.record({
      superAdminId: meta.superAdminId || null,
      action: 'admin.announcement.test_sent',
      targetType: 'platform',
      targetId: null,
      targetTenantId: null,
      changes: { subject: input.subject, to: me.email },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return { to: me.email, tenantName: sample?.tenantName ?? null };
  }

  /** Destinatarios de un anuncio, por páginas, con filtro, búsqueda y el recuento de cada filtro. */
  async recipients(
    id: string,
    q: { filter?: string; search?: string; cursor?: string } = {},
  ): Promise<AnnouncementRecipientsPageDto> {
    await this.findOrThrow(id);
    const where = this.recipientsWhere(id, q);
    const rows = await this.admin.platformAnnouncementRecipient.findMany({
      where,
      orderBy: [{ tenantName: 'asc' }, { email: 'asc' }, { id: 'asc' }],
      take: RECIPIENTS_PAGE_SIZE + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, RECIPIENTS_PAGE_SIZE);
    return {
      items: page.map((r) => this.recipientDto(r)),
      nextCursor: rows.length > RECIPIENTS_PAGE_SIZE ? (page[page.length - 1]?.id ?? null) : null,
      counts: await this.recipientCounts(id, q.search),
    };
  }

  /** CSV de los destinatarios (con el filtro y la búsqueda de la pantalla). */
  async recipientsCsv(id: string, q: { filter?: string; search?: string } = {}): Promise<string> {
    await this.findOrThrow(id);
    const rows = await this.admin.platformAnnouncementRecipient.findMany({
      where: this.recipientsWhere(id, q),
      orderBy: [{ tenantName: 'asc' }, { email: 'asc' }, { id: 'asc' }],
      take: RECIPIENTS_CSV_MAX,
    });
    const header = ['Tenant', 'Nombre', 'Email', 'Estado', 'Motivo', 'Enviado', 'Envíos'];
    const lines = rows.map((r) =>
      [
        csvCell(r.tenantName),
        csvCell(r.fullName),
        csvCell(r.email),
        csvCell(announcementRecipientStateLabel(r)),
        csvCell(r.reason && r.reason !== 'opted_out' && r.reason !== 'blocked' ? r.reason : null),
        csvCell(r.sentAt ? formatSpainDateTime(r.sentAt) : null),
        csvCell(r.round + 1),
      ].join(';'),
    );
    return `${CSV_BOM}${[header.join(';'), ...lines].join('\r\n')}\r\n`;
  }

  private recipientsWhere(
    id: string,
    q: { filter?: string; search?: string },
  ): Prisma.PlatformAnnouncementRecipientWhereInput {
    const filter = (q.filter ?? 'all') as AnnouncementRecipientFilter;
    if (!ANNOUNCEMENT_RECIPIENT_FILTERS.includes(filter)) {
      throw new BadRequestException({ code: 'invalid_filter', message: 'Filtro no válido' });
    }
    return {
      announcementId: id,
      ...recipientFilterWhere(filter),
      ...this.recipientSearch(q.search),
    };
  }

  private recipientSearch(search?: string): Prisma.PlatformAnnouncementRecipientWhereInput {
    const text = search?.trim().slice(0, 100);
    if (!text) return {};
    return {
      AND: [
        {
          OR: [
            { email: insensitiveContains(text) },
            { tenantName: insensitiveContains(text) },
            { fullName: insensitiveContains(text) },
          ],
        },
      ],
    };
  }

  private async recipientCounts(
    id: string,
    search?: string,
  ): Promise<Record<AnnouncementRecipientFilter, number>> {
    const groups = await this.admin.platformAnnouncementRecipient.groupBy({
      by: ['status', 'reason', 'delivery'],
      where: { announcementId: id, ...this.recipientSearch(search) },
      _count: { _all: true },
    });
    const c = Object.fromEntries(ANNOUNCEMENT_RECIPIENT_FILTERS.map((f) => [f, 0])) as Record<
      AnnouncementRecipientFilter,
      number
    >;
    for (const g of groups) {
      const n = g._count._all;
      c.all += n;
      if (g.status === 'pending') c.pending += n;
      else if (g.status === 'failed') c.failed += n;
      else if (g.status === 'skipped' && g.reason === 'opted_out') c.opted_out += n;
      else if (g.status === 'skipped' && g.reason === 'blocked') c.blocked += n;
      else if (g.status === 'sent') {
        c.sent += n;
        if (g.delivery === 'delivered' || g.delivery === 'complained') c.delivered += n;
        if (g.delivery === 'complained') c.complained += n;
        else if (g.delivery === 'bounced') c.bounced += n;
        else if (g.delivery === 'failed') c.failed += n;
      }
    }
    return c;
  }

  private recipientDto(
    r: Prisma.PlatformAnnouncementRecipientGetPayload<object>,
  ): AnnouncementRecipientDto {
    return {
      id: r.id,
      tenantId: r.tenantId,
      tenantName: r.tenantName,
      userId: r.userId,
      fullName: r.fullName,
      email: r.email,
      status: r.status as AnnouncementRecipientDto['status'],
      reason: r.reason,
      delivery: r.delivery,
      round: r.round,
      sentAt: r.sentAt?.toISOString() ?? null,
      emailLogId: r.emailLogId,
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  /**
   * «Reanudar»: vuelve a encolar solo a los pendientes cuyo correo no ha salido
   * (la cola se vació, el worker se cayó). Además de la reanudación automática
   * de los que se quedan en «Enviando».
   */
  async resume(id: string, meta: ActionMeta): Promise<AdminBroadcastResultDto> {
    assertRecoveryWriteAllowed('reanudar un anuncio');
    const row = await this.findOrThrow(id);
    if (!row.recipientsResolvedAt || (row.status !== 'sent' && row.status !== 'sending')) {
      throw new BadRequestException({
        code: 'announcement_not_resumable',
        message: 'Solo se reanuda un anuncio que ya ha empezado a enviarse.',
      });
    }
    const pending = await this.admin.platformAnnouncementRecipient.count({
      where: { announcementId: id, status: 'pending' },
    });
    if (pending === 0) {
      throw new ConflictException({
        code: 'announcement_nothing_pending',
        message: 'No queda nadie pendiente: ya ha salido a todos.',
      });
    }
    const res = await this.comms.resumePending(id, meta);
    if (res.recipients === 0) {
      throw new ConflictException({
        code: 'announcement_recently_queued',
        message:
          'Los pendientes se acaban de encolar o se están enviando ahora. Espera unos minutos antes de reanudar.',
      });
    }
    return res;
  }

  /** Enviar ya (sin fecha) o programarlo. */
  async send(id: string, scheduledFor: string | null, meta: ActionMeta) {
    assertRecoveryWriteAllowed('enviar o programar un anuncio');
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
    assertRecoveryWriteAllowed('reenviar un anuncio');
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
    if (recoveryBlocksExternal()) return 0;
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
    if (recoveryBlocksExternal()) return 0;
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
      origin: (r.origin as PlatformAnnouncementOrigin) ?? 'campaign',
      createdByName: r.createdBy?.fullName ?? null,
      scheduledByName: r.scheduledBy?.fullName ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }
}
