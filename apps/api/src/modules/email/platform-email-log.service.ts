import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  PLATFORM_EMAIL_KIND_INFO,
  PLATFORM_EMAIL_KIND_NONE,
  PLATFORM_EMAIL_LOG_STATUS_LABELS,
  madridWeekStart,
  redactSecretPaths,
  type PlatformEmailKind,
  type PlatformEmailBodyDto,
  type PlatformEmailLogDto,
  type PlatformEmailProblemDto,
  type PlatformEmailStatsDto,
  type PlatformEmailStatsKindDto,
  type PlatformEmailStatsWeekDto,
  type PlatformEmailLogPageDto,
  type PlatformEmailLogStatus,
  type PlatformSenderCategory,
} from '@storageos/shared';

import { csvLineCell } from '../../common/csv';
import { zonedDayStart, zonedNextDayStart } from '../../common/format';
import { insensitiveContains, insensitiveEquals } from '../../common/insensitive-match';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Env } from '../../config/env.schema';

export interface PlatformEmailRecord {
  to: string;
  subject: string;
  text: string;
  html?: string | undefined;
  announcementId?: string | undefined;
  kind?: PlatformEmailKind | undefined;
  category?: PlatformSenderCategory | undefined;
  status: 'sent' | 'failed' | 'suppressed';
  provider?: string | null | undefined;
  providerMessageId?: string | null | undefined;
  /** Salió por el proveedor de respaldo. */
  viaFallback?: boolean | undefined;
  error?: string | null | undefined;
  /**
   * Tenant al que se refiere el correo. `null` = de ninguno (alertas al
   * administrador, contactos de la web…). Sin él (`undefined`) se deduce del
   * destinatario, como último recurso.
   */
  tenantId?: string | null | undefined;
  /** Inquilino o contacto del tenant que nombra el correo (RGPD). */
  customerId?: string | null | undefined;
  leadId?: string | null | undefined;
  /**
   * Trabajo de la cola que lo envía: los reintentos actualizan la misma fila
   * en vez de crear otra («un correo, una fila»).
   */
  jobKey?: string | undefined;
  /** Número de intento (1, 2, 3…). */
  attempt?: number | undefined;
  /** Fallo de un intento que la cola va a repetir. */
  retrying?: boolean | undefined;
  /** Remitente, respuesta y cabeceras: para poder reenviarlo igual. */
  fromName?: string | null | undefined;
  replyTo?: { email: string; name?: string | undefined } | null | undefined;
  headers?: Record<string, string> | null | undefined;
  resendOfId?: string | undefined;
  /** No se debe reenviar solo (ya es un reenvío automático, o es una prueba). */
  noAutoRetry?: boolean | undefined;
}

export interface PlatformEmailLogFilters {
  cursor?: string;
  limit?: number;
  search?: string;
  tenantId?: string;
  kind?: string;
  status?: string;
  announcementId?: string;
  /** Una dirección exacta (la ficha de la dirección). */
  recipient?: string;
  /** Días (YYYY-MM-DD) en hora de España, los dos incluidos. */
  from?: string;
  to?: string;
  /**
   * Sin las alertas al administrador (MRR, impagos, resumen semanal): el rol
   * soporte no las ve; solo el superadmin.
   */
  hideAdminAlerts?: boolean;
}

/** Tipo de las alertas al administrador (solo las ve el superadmin). */
export const ADMIN_ALERT_KIND = 'admin_alert';

/**
 * Historial de los correos que manda la plataforma (los que salen sin
 * `tenantId`). Los de un tenant a sus inquilinos quedan en `communications`.
 * Registrar nunca rompe un envío.
 */
@Injectable()
export class PlatformEmailLogService {
  private readonly logger = new Logger(PlatformEmailLogService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Guarda el correo (o actualiza su fila si es un reintento). Devuelve su id. */
  async record(r: PlatformEmailRecord): Promise<string | null> {
    try {
      const category = r.kind ? PLATFORM_EMAIL_KIND_INFO[r.kind].category : (r.category ?? null);
      const account = category === 'account';
      const attempt = Math.max(1, r.attempt ?? 1);
      const error = r.error
        ? (r.retrying
            ? `Intento ${attempt} fallido, se reintentará: ${r.error}`
            : attempt > 1
              ? `Falló tras ${attempt} intentos: ${r.error}`
              : r.error
          ).slice(0, 1000)
        : null;
      // Lo que cambia en cada intento.
      const outcome = {
        status: r.status,
        provider: r.provider ?? null,
        providerMessageId: r.providerMessageId ?? null,
        viaFallback: r.viaFallback ?? false,
        errorMessage: error,
        attempts: attempt,
      };
      if (r.jobKey) {
        const existing = await this.admin.platformEmailLog.findFirst({
          where: { jobKey: r.jobKey },
          select: { id: true },
        });
        if (existing) {
          await this.admin.platformEmailLog.update({ where: { id: existing.id }, data: outcome });
          return existing.id;
        }
      }
      const tenantId = r.tenantId !== undefined ? r.tenantId : await this.tenantFor(r.to);
      const data: Prisma.PlatformEmailLogUncheckedCreateInput = {
        ...outcome,
        tenantId,
        customerId: r.customerId ?? null,
        leadId: r.leadId ?? null,
        recipient: r.to.toLowerCase(),
        subject: r.subject.slice(0, 500),
        // Los correos de cuenta llevan enlaces que dan acceso: no se guardan.
        bodyText: account ? null : r.text.slice(0, 20_000),
        bodyHtml: account || !r.html ? null : r.html.slice(0, 200_000),
        announcementId: r.announcementId ?? null,
        kind: r.kind ?? null,
        category,
        jobKey: r.jobKey ?? null,
        fromName: r.fromName ? r.fromName.slice(0, 70) : null,
        replyTo: r.replyTo?.email ?? null,
        ...(r.headers && Object.keys(r.headers).length > 0
          ? { headers: r.headers as Prisma.InputJsonValue }
          : {}),
        resendOfId: r.resendOfId ?? null,
        autoRetriedAt: r.noAutoRetry ? new Date() : null,
      };
      try {
        const row = await this.admin.platformEmailLog.create({ data, select: { id: true } });
        return row.id;
      } catch (err) {
        // Dos intentos del mismo trabajo a la vez: el otro creó la fila.
        if (r.jobKey && (err as { code?: string }).code === 'P2002') {
          await this.admin.platformEmailLog.updateMany({
            where: { jobKey: r.jobKey },
            data: outcome,
          });
          return null;
        }
        throw err;
      }
    } catch (err) {
      this.logger.warn(
        `[platform-email-log] no se pudo registrar el correo a ${r.to}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  /**
   * Aviso de entrega de Brevo/Resend para un correo de la plataforma.
   * Devuelve true si era uno de los suyos.
   */
  async applyDelivery(
    messageIds: string[],
    e: { outcome: string; reason: string | null; occurredAt: Date },
  ): Promise<boolean> {
    // El destinatario del anuncio guarda el resultado aunque el historial se borre.
    await this.applyAnnouncementDelivery(messageIds, e.outcome);
    const row = await this.admin.platformEmailLog.findFirst({
      where: { providerMessageId: { in: messageIds } },
      select: { id: true },
    });
    if (!row) return false;
    // Un rebote temporal queda como rebotado con su motivo; si el reintento
    // llega, pasa a entregado, y si rebota del todo, cambia el motivo.
    const softBounced = { status: 'bounced', errorMessage: { startsWith: 'Rebote temporal' } };
    if (e.outcome === 'delivered') {
      await this.admin.platformEmailLog.updateMany({
        where: { id: row.id, OR: [{ status: 'sent' }, softBounced] },
        data: { status: 'delivered', deliveredAt: e.occurredAt, errorMessage: null },
      });
    } else if (e.outcome === 'soft_bounced') {
      await this.admin.platformEmailLog.updateMany({
        where: { id: row.id, status: 'sent' },
        data: { status: 'bounced', errorMessage: e.reason },
      });
    } else if (e.outcome === 'bounced' || e.outcome === 'failed') {
      await this.admin.platformEmailLog.updateMany({
        where: { id: row.id, OR: [{ status: { in: ['sent', 'delivered'] } }, softBounced] },
        data: { status: e.outcome, errorMessage: e.reason },
      });
    }
    return true;
  }

  /** Entregado, rebotado o fallido en el destinatario guardado del anuncio. */
  private async applyAnnouncementDelivery(messageIds: string[], outcome: string): Promise<void> {
    const delivery =
      outcome === 'delivered'
        ? 'delivered'
        : outcome === 'bounced' || outcome === 'soft_bounced'
          ? 'bounced'
          : outcome === 'failed'
            ? 'failed'
            : outcome === 'complained'
              ? 'complained'
              : null;
    if (!delivery || messageIds.length === 0) return;
    await this.admin.platformAnnouncementRecipient
      .updateMany({
        // Una queja no se pisa con un «entregado» posterior.
        where: {
          providerMessageId: { in: messageIds },
          OR: [{ delivery: null }, { delivery: { not: 'complained' } }],
        },
        data: { delivery },
      })
      .catch(() => undefined);
  }

  /**
   * Queja de spam sobre un correo de la plataforma: la fila queda marcada
   * («Marcó spam» en Correos enviados). Devuelve la fila o null si no es suya.
   */
  async markComplaint(
    messageIds: string[],
    occurredAt: Date,
  ): Promise<{ id: string; recipient: string; tenantId: string | null } | null> {
    // El destinatario guardado del anuncio también la anota (cifras del anuncio).
    await this.applyAnnouncementDelivery(messageIds, 'complained');
    const row = await this.admin.platformEmailLog.findFirst({
      where: { providerMessageId: { in: messageIds } },
      select: { id: true, recipient: true, tenantId: true },
    });
    if (!row) return null;
    await this.admin.platformEmailLog.updateMany({
      where: { id: row.id, complainedAt: null },
      data: { complainedAt: occurredAt },
    });
    return row;
  }

  async list(f: PlatformEmailLogFilters): Promise<PlatformEmailLogPageDto> {
    const take = Math.min(Math.max(f.limit ?? 50, 1), 100);
    const where = this.whereFor(f);
    // Sin los cuerpos: la lista no los enseña (se piden al abrir el correo).
    const rows = await this.admin.platformEmailLog.findMany({
      where,
      select: {
        id: true,
        tenantId: true,
        tenant: { select: { name: true } },
        recipient: true,
        subject: true,
        kind: true,
        category: true,
        status: true,
        provider: true,
        errorMessage: true,
        deliveredAt: true,
        complainedAt: true,
        announcementId: true,
        attempts: true,
        resendOfId: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(f.cursor ? { cursor: { id: f.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, take);
    const withBody = await this.bodyFlags(page.map((r) => r.id));
    return {
      items: page.map(
        (r): PlatformEmailLogDto => ({
          id: r.id,
          tenantId: r.tenantId,
          tenantName: r.tenant?.name ?? null,
          recipient: r.recipient,
          subject: r.subject,
          hasText: withBody.text.has(r.id),
          kind: r.kind,
          category: r.category,
          status: r.status as PlatformEmailLogStatus,
          provider: r.provider,
          errorMessage: r.errorMessage,
          deliveredAt: r.deliveredAt?.toISOString() ?? null,
          complainedAt: r.complainedAt?.toISOString() ?? null,
          hasHtml: withBody.html.has(r.id),
          announcementId: r.announcementId,
          attempts: r.attempts,
          resendOfId: r.resendOfId,
          createdAt: r.createdAt.toISOString(),
        }),
      ),
      nextCursor: rows.length > take ? (page[page.length - 1]?.id ?? null) : null,
      retentionDays: this.config.get('RETENTION_COMMUNICATIONS_DAYS', { infer: true }),
    };
  }

  /** Qué correos guardaron texto y HTML, sin leer los cuerpos. */
  private async bodyFlags(ids: string[]): Promise<{ text: Set<string>; html: Set<string> }> {
    if (ids.length === 0) return { text: new Set(), html: new Set() };
    const rows = await this.admin.$queryRaw<
      Array<{ id: string; has_text: boolean; has_html: boolean }>
    >(Prisma.sql`
      SELECT id::text AS id, body_text IS NOT NULL AS has_text, body_html IS NOT NULL AS has_html
        FROM platform_email_logs
       WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`);
    return {
      text: new Set(rows.filter((r) => r.has_text).map((r) => r.id)),
      html: new Set(rows.filter((r) => r.has_html).map((r) => r.id)),
    };
  }

  /**
   * Tenant del destinatario, solo como último recurso (el envío no dijo a qué
   * tenant se refería): un usuario con ese email (si es de un solo tenant) o el
   * email de facturación.
   */
  private async tenantFor(email: string): Promise<string | null> {
    const users = await this.admin.user.findMany({
      where: { email: insensitiveEquals(email) },
      select: { tenantId: true },
      take: 5,
    });
    const ids = [...new Set(users.map((u) => u.tenantId))];
    if (ids.length === 1) return ids[0] ?? null;
    if (ids.length > 1) return null;
    const tenants = await this.admin.tenant.findMany({
      where: { billingEmail: insensitiveEquals(email) },
      select: { id: true },
      take: 2,
    });
    return tenants.length === 1 ? (tenants[0]?.id ?? null) : null;
  }

  private whereFor(f: PlatformEmailLogFilters): Prisma.PlatformEmailLogWhereInput {
    const where: Prisma.PlatformEmailLogWhereInput = {};
    if (f.tenantId) where.tenantId = f.tenantId;
    if (f.kind === PLATFORM_EMAIL_KIND_NONE) where.kind = null;
    else if (f.kind) where.kind = f.kind;
    // «Marcó spam» no es un estado de entrega: es la marca de la queja.
    if (f.status === 'complained') where.complainedAt = { not: null };
    else if (f.status) where.status = f.status;
    if (f.announcementId) where.announcementId = f.announcementId;
    // Se guarda en minúsculas: igualdad exacta (sin comodines).
    if (f.recipient) where.recipient = f.recipient.trim().toLowerCase();
    // Días en hora de España, los dos incluidos.
    if (f.from || f.to) {
      where.createdAt = {
        ...(f.from ? { gte: zonedDayStart(f.from) } : {}),
        ...(f.to ? { lt: zonedNextDayStart(f.to) } : {}),
      };
    }
    const q = f.search?.trim();
    if (q) {
      const contains = insensitiveContains(q);
      where.OR = [{ recipient: contains }, { subject: contains }, { tenant: { name: contains } }];
    }
    // `kind <> 'admin_alert'` dejaría fuera los correos sin tipo (NULL).
    if (f.hideAdminAlerts) {
      where.AND = [{ OR: [{ kind: null }, { kind: { not: ADMIN_ALERT_KIND } }] }];
    }
    return where;
  }

  /**
   * HTML y texto de un correo (null en los de cuenta). Los enlaces personales
   * (baja, encuesta, informe firmado…) se tapan: quien mira el historial no
   * debe poder darse de baja o responder en nombre del destinatario.
   */
  async body(id: string, opts: { hideAdminAlerts?: boolean } = {}): Promise<PlatformEmailBodyDto> {
    const row = await this.admin.platformEmailLog.findUnique({
      where: { id },
      select: { bodyHtml: true, bodyText: true, kind: true },
    });
    // Una alerta al administrador no existe para quien no puede verla.
    if (!row || (opts.hideAdminAlerts && row.kind === ADMIN_ALERT_KIND)) {
      throw new NotFoundException({ code: 'email_not_found', message: 'Correo no encontrado' });
    }
    return {
      html: row.bodyHtml === null ? null : redactPersonalLinks(row.bodyHtml),
      text: row.bodyText === null ? null : redactPersonalLinks(row.bodyText),
    };
  }

  /**
   * Lo que hace falta para reenviar un correo (solo los que se guardaron
   * enteros), con su remitente, respuesta y cabeceras.
   */
  async forResend(id: string): Promise<{
    recipient: string;
    subject: string;
    html: string;
    text: string;
    kind: PlatformEmailKind | null;
    category: PlatformSenderCategory | null;
    announcementId: string | null;
    tenantId: string | null;
    customerId: string | null;
    leadId: string | null;
    fromName: string | null;
    replyTo: string | null;
    headers: Record<string, string> | null;
  }> {
    const row = await this.admin.platformEmailLog.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({ code: 'email_not_found', message: 'Correo no encontrado' });
    }
    if (!row.bodyHtml || !row.bodyText) {
      throw new BadRequestException({
        code: 'email_not_resendable',
        message: 'Este correo no se puede reenviar (los de acceso a la cuenta no se guardan).',
      });
    }
    const headers =
      row.headers && typeof row.headers === 'object' && !Array.isArray(row.headers)
        ? Object.fromEntries(
            Object.entries(row.headers as Record<string, unknown>).filter(
              (e): e is [string, string] => typeof e[1] === 'string',
            ),
          )
        : null;
    return {
      recipient: row.recipient,
      subject: row.subject,
      html: row.bodyHtml,
      text: row.bodyText,
      kind: (row.kind as PlatformEmailKind | null) ?? null,
      category: (row.category as PlatformSenderCategory | null) ?? null,
      announcementId: row.announcementId,
      tenantId: row.tenantId,
      customerId: row.customerId,
      leadId: row.leadId,
      fromName: row.fromName,
      replyTo: row.replyTo,
      headers: headers && Object.keys(headers).length > 0 ? headers : null,
    };
  }

  /**
   * Reserva el reenvío de un correo: dos clics (o dos super admins) en menos
   * de 30 segundos mandan uno solo.
   */
  async claimResend(id: string): Promise<boolean> {
    const res = await this.admin.platformEmailLog.updateMany({
      where: {
        id,
        OR: [{ lastResentAt: null }, { lastResentAt: { lt: new Date(Date.now() - 30_000) } }],
      },
      data: { lastResentAt: new Date() },
    });
    return res.count === 1;
  }

  /** Por semana (las últimas N, en hora de España) y por tipo de correo. */
  async stats(weeks: number): Promise<PlatformEmailStatsDto> {
    const n = Math.min(Math.max(weeks, 1), 26);
    const firstWeek = madridWeekStart(new Date(Date.now() - (n - 1) * 7 * 86_400_000));
    const start = zonedDayStart(firstWeek);
    // Agrupado en la base de datos: antes se cargaban todas las filas.
    const [byWeek, byKind] = await Promise.all([
      this.admin.$queryRaw<Array<{ week: string; status: string; n: bigint }>>(Prisma.sql`
        SELECT to_char(date_trunc('week', created_at AT TIME ZONE 'Europe/Madrid'), 'YYYY-MM-DD') AS week,
               status, count(*) AS n
          FROM platform_email_logs
         WHERE created_at >= ${start}
         GROUP BY 1, 2`),
      this.admin.$queryRaw<Array<{ kind: string | null; status: string; n: bigint }>>(Prisma.sql`
        SELECT kind, status, count(*) AS n
          FROM platform_email_logs
         WHERE created_at >= ${start}
         GROUP BY 1, 2`),
    ]);
    const weekMap = new Map<string, PlatformEmailStatsWeekDto>();
    for (let i = 0; i < n; i += 1) {
      const d = new Date(`${firstWeek}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i * 7);
      const key = d.toISOString().slice(0, 10);
      weekMap.set(key, { week: key, sent: 0, delivered: 0, bounced: 0, failed: 0 });
    }
    for (const r of byWeek) {
      const w = weekMap.get(r.week);
      if (!w) continue;
      const count = Number(r.n);
      w.sent += count;
      if (r.status === 'delivered') w.delivered += count;
      if (r.status === 'bounced') w.bounced += count;
      if (r.status === 'failed' || r.status === 'suppressed') w.failed += count;
    }
    const kindMap = new Map<string, PlatformEmailStatsKindDto>();
    for (const r of byKind) {
      const k = r.kind ?? '';
      const kd = kindMap.get(k) ?? {
        kind: r.kind,
        total: 0,
        delivered: 0,
        bounced: 0,
        failed: 0,
        suppressed: 0,
      };
      const count = Number(r.n);
      kd.total += count;
      if (r.status === 'delivered') kd.delivered += count;
      if (r.status === 'bounced') kd.bounced += count;
      if (r.status === 'failed') kd.failed += count;
      if (r.status === 'suppressed') kd.suppressed += count;
      kindMap.set(k, kd);
    }
    return {
      weeks: [...weekMap.values()],
      byKind: [...kindMap.values()].sort((a, b) => b.total - a.total),
    };
  }

  /**
   * Direcciones con dos o más rebotes o fallos en 90 días, o bloqueadas a las
   * que se sigue intentando escribir. Cada correo cuenta una vez (los
   * reintentos de la cola ya no dejan filas aparte).
   */
  async problems(): Promise<PlatformEmailProblemDto[]> {
    const since = new Date(Date.now() - 90 * 86_400_000);
    const groups = await this.admin.platformEmailLog.groupBy({
      by: ['recipient', 'status'],
      where: { createdAt: { gte: since }, status: { in: ['bounced', 'failed', 'suppressed'] } },
      _count: { _all: true },
      _max: { createdAt: true },
    });
    const byRecipient = new Map<
      string,
      { bounced: number; failed: number; suppressed: number; lastAt: Date }
    >();
    for (const g of groups) {
      const cur = byRecipient.get(g.recipient) ?? {
        bounced: 0,
        failed: 0,
        suppressed: 0,
        lastAt: new Date(0),
      };
      if (g.status === 'bounced') cur.bounced += g._count._all;
      else if (g.status === 'suppressed') cur.suppressed += g._count._all;
      else cur.failed += g._count._all;
      if (g._max.createdAt && g._max.createdAt > cur.lastAt) cur.lastAt = g._max.createdAt;
      byRecipient.set(g.recipient, cur);
    }
    const repeated = [...byRecipient.entries()].filter(
      ([, v]) => v.bounced + v.failed >= 2 || v.suppressed >= 2,
    );
    if (repeated.length === 0) return [];
    const emails = repeated.map(([e]) => e);
    const [lasts, users, blocks] = await Promise.all([
      this.admin.platformEmailLog.findMany({
        where: {
          recipient: { in: emails },
          status: { in: ['bounced', 'failed', 'suppressed'] },
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['recipient'],
        select: {
          recipient: true,
          errorMessage: true,
          tenantId: true,
          tenant: { select: { name: true } },
        },
      }),
      this.admin.user.findMany({
        where: { email: { in: emails, mode: 'insensitive' }, role: 'owner' },
        select: { email: true, tenantId: true, tenant: { select: { name: true } } },
      }),
      this.admin.emailSuppression.findMany({
        where: { email: { in: emails }, tenantId: null, scope: 'all' },
        select: { email: true },
      }),
    ]);
    const lastBy = new Map(lasts.map((l) => [l.recipient, l]));
    const ownerBy = new Map(users.map((u) => [u.email.toLowerCase(), u]));
    const blocked = new Set(blocks.map((b) => b.email));
    return repeated
      .map(([recipient, v]): PlatformEmailProblemDto => {
        const last = lastBy.get(recipient);
        const owner = ownerBy.get(recipient);
        return {
          recipient,
          tenantId: owner?.tenantId ?? last?.tenantId ?? null,
          tenantName: owner?.tenant.name ?? last?.tenant?.name ?? null,
          isOwner: !!owner,
          bounced: v.bounced,
          failed: v.failed,
          suppressed: v.suppressed,
          blocked: blocked.has(recipient),
          lastError: last?.errorMessage ?? null,
          lastAt: v.lastAt.toISOString(),
        };
      })
      .sort((a, b) => b.bounced + b.failed - (a.bounced + a.failed));
  }

  /**
   * CSV (`;`) de lo filtrado, hasta 5.000 filas. Si hay más, la última línea lo
   * dice (`CSV_TRUNCATED_NOTE`) para que la pantalla avise.
   */
  async exportCsv(f: PlatformEmailLogFilters): Promise<string> {
    const rows = await this.admin.platformEmailLog.findMany({
      where: this.whereFor(f),
      select: {
        createdAt: true,
        recipient: true,
        tenant: { select: { name: true } },
        subject: true,
        kind: true,
        status: true,
        provider: true,
        deliveredAt: true,
        complainedAt: true,
        attempts: true,
        errorMessage: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: CSV_MAX_ROWS + 1,
    });
    const cell = csvLineCell;
    const madrid = (d: Date) => d.toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });
    const head = [
      'Fecha',
      'Destinatario',
      'Tenant',
      'Asunto',
      'Tipo',
      'Estado',
      'Entregado',
      'Proveedor',
      'Intentos',
      'Error',
    ];
    const lines = rows.slice(0, CSV_MAX_ROWS).map((r) => {
      const status =
        PLATFORM_EMAIL_LOG_STATUS_LABELS[r.status as PlatformEmailLogStatus] ?? r.status;
      return [
        madrid(r.createdAt),
        r.recipient,
        r.tenant?.name ?? '',
        r.subject,
        r.kind
          ? (PLATFORM_EMAIL_KIND_INFO[r.kind as PlatformEmailKind]?.label ?? r.kind)
          : 'Sin tipo',
        r.complainedAt ? `${status} · marcó spam` : status,
        r.deliveredAt ? madrid(r.deliveredAt) : '',
        r.provider ?? '',
        String(r.attempts),
        r.errorMessage ?? '',
      ]
        .map(cell)
        .join(';');
    });
    if (rows.length > CSV_MAX_ROWS) lines.push(cell(CSV_TRUNCATED_NOTE));
    return `${String.fromCharCode(0xfeff)}${[head.join(';'), ...lines].join('\n')}\n`;
  }
}

export const CSV_MAX_ROWS = 5000;
/** Última línea del CSV cuando hay más correos de los que caben. */
export const CSV_TRUNCATED_NOTE =
  'Solo están los 5.000 correos más recientes: acota las fechas o los filtros para ver el resto.';

/** Tapa los enlaces personales de un correo guardado (baja, encuesta, informe…). */
export function redactPersonalLinks(body: string): string {
  return redactSecretPaths(body).replace(PERSONAL_PUBLIC_LINK_RE, '$1enlace-personal');
}

/** Enlaces del API con un código del destinatario (baja de un clic, informes, propuestas…). */
const PERSONAL_PUBLIC_LINK_RE =
  /(\/v1\/public\/(?:unsubscribe|product-updates-digest\/unsubscribe|report-files|accountant-reports|owner-statements|invoices|offers)\/)[^\s"'<>?#]+/g;
