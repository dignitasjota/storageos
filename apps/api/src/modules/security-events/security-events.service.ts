import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type SecurityEvent, type SecurityEventType } from '@storageos/database';
import { isoToZonedParts, STALE_INVITATION_REASONS, zonedWallTimeToIso } from '@storageos/shared';

import { TtlCache } from '../../common/cache/ttl-cache';
import { insensitiveContains } from '../../common/insensitive-match';
import { normalizeIp } from '../../common/security/normalize-ip';
import { OncePerWindow } from '../../common/security/once-per-window';
import { PrismaAdminService } from '../database/prisma-admin.service';

/** Argumentos para persistir un evento de seguridad. */
export interface RecordSecurityEventArgs {
  eventType: SecurityEventType;
  emailAttempted?: string | null | undefined;
  tenantSlugAttempted?: string | null | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  reason?: string | null | undefined;
  rawMetadata?: Record<string, unknown> | undefined;
}

/** Filtros para listar eventos. */
export interface ListSecurityEventsArgs {
  eventType?: SecurityEventType | undefined;
  emailAttempted?: string | undefined;
  ipAddress?: string | undefined;
  fromDate?: Date | undefined;
  toDate?: Date | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export type SecurityEventWithTenant = SecurityEvent & {
  tenant: { id: string; name: string } | null;
};

export interface ListSecurityEventsResult {
  items: SecurityEventWithTenant[];
  nextCursor: string | null;
}

/** Intentos de entrar al panel admin. */
export const ADMIN_FAILURE_EVENT_TYPES = [
  'admin_login_failed',
  'admin_two_factor_failed',
] as const satisfies readonly SecurityEventType[];

/** Fallos que cuentan por email para la fuerza bruta. */
export const EMAIL_FAILURE_EVENT_TYPES = [
  'login_failed_wrong_password',
  'login_failed_email_not_found',
  'portal_login_failed',
  'two_factor_failed',
  ...ADMIN_FAILURE_EVENT_TYPES,
] as const satisfies readonly SecurityEventType[];

/**
 * Fallos que cuentan por IP: además, el barrido de slugs, lo que frena el
 * límite de peticiones y los enlaces o claves inventados. `login_blocked` no
 * está: avisar de algo que ya está cortado solo hace ruido.
 */
export const IP_FAILURE_EVENT_TYPES = [
  ...EMAIL_FAILURE_EVENT_TYPES,
  'login_failed_tenant_not_found',
  'login_failed_throttled',
  'register_throttled',
  'password_reset_throttled',
  'invitation_token_invalid',
  'api_key_invalid',
] as const satisfies readonly SecurityEventType[];

/** Los eventos de esos tipos, sin los enlaces de invitación viejos de verdad. */
function failuresWhere(types: readonly SecurityEventType[]): Prisma.SecurityEventWhereInput {
  return {
    eventType: { in: [...types] },
    OR: [
      { eventType: { not: 'invitation_token_invalid' } },
      { reason: null },
      { reason: { notIn: [...STALE_INVITATION_REASONS] } },
    ],
  };
}

/** Algo que ahora mismo merece un aviso. */
export interface SecuritySignal {
  /** `email` e `ip` superan el umbral; `reuse` y `recovered` bastan con una vez. */
  kind: 'email' | 'ip' | 'reuse' | 'recovered';
  identifier: string;
  count: number;
  /** Ya hay un bloqueo en vigor para ese email o esa IP. */
  blocked: boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SPAIN = 'Europe/Madrid';
const HOUR_MS = 3_600_000;

/** Topes de lo que llega de fuera: sin ellos una fila puede pesar cientos de KB. */
const MAX_EMAIL = 320;
const MAX_USER_AGENT = 512;
const MAX_SLUG = 100;
const MAX_REASON = 100;

function clip(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Persiste y consulta eventos de seguridad globales (sin tenant context).
 *
 * La tabla `security_events` es global (sin RLS) y solo es accesible via
 * `PrismaAdminService`. El endpoint `/admin/security-events` la expone al
 * super admin.
 *
 * Retencion `RETENTION_SECURITY_EVENTS_DAYS` gestionada por cron diario (`cleanup`).
 */
@Injectable()
export class SecurityEventsService {
  private readonly logger = new Logger(SecurityEventsService.name);
  private readonly limiter = new OncePerWindow(60_000);
  private readonly statsCache = new TtlCache<SecurityEventStatsResult>(
    process.env.NODE_ENV === 'test' ? 0 : 20_000,
  );

  constructor(private readonly admin: PrismaAdminService) {}

  /**
   * Persiste un evento de seguridad. No throwea si la BD falla: el flujo
   * de auth no debe romperse porque la auditoria no este disponible. En
   * ese caso loggea con `warn` para que quede traza en pino.
   */
  async record(args: RecordSecurityEventArgs): Promise<void> {
    try {
      await this.admin.securityEvent.create({
        data: {
          eventType: args.eventType,
          emailAttempted: clip(args.emailAttempted, MAX_EMAIL),
          tenantSlugAttempted: clip(args.tenantSlugAttempted, MAX_SLUG),
          ipAddress: args.ipAddress ? normalizeIp(args.ipAddress) : null,
          userAgent: clip(args.userAgent, MAX_USER_AGENT),
          reason: clip(args.reason, MAX_REASON),
          // Prisma diferencia null SQL vs JsonNull: usamos DbNull para que
          // la columna quede NULL en SQL (no el JSON literal `null`).
          rawMetadata:
            args.rawMetadata === undefined || args.rawMetadata === null
              ? Prisma.DbNull
              : (args.rawMetadata as Prisma.InputJsonValue),
        },
      });
    } catch (err) {
      this.logger.warn(
        `No se pudo persistir security_event ${args.eventType}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Como `record`, pero como mucho una vez por minuto y clave: para lo que se
   * puede repetir miles de veces. Cuántas se han omitido queda en el siguiente.
   */
  async recordOnce(key: string, args: RecordSecurityEventArgs): Promise<void> {
    const slot = this.limiter.take(`${args.eventType}|${key}`);
    if (!slot) return;
    await this.record(
      slot.skipped > 0
        ? { ...args, rawMetadata: { ...(args.rawMetadata ?? {}), omitted: slot.skipped } }
        : args,
    );
  }

  /**
   * Lista eventos con paginacion cursor (id desc + occurredAt desc). El
   * cursor es el `id` del ultimo elemento de la pagina anterior. Limit
   * default 50, maximo 200.
   */
  async list(args: ListSecurityEventsArgs): Promise<ListSecurityEventsResult> {
    const limit = Math.min(Math.max(args.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

    const where: Prisma.SecurityEventWhereInput = {};
    if (args.eventType) where.eventType = args.eventType;
    if (args.emailAttempted) {
      where.emailAttempted = insensitiveContains(args.emailAttempted.trim());
    }
    if (args.ipAddress) where.ipAddress = normalizeIp(args.ipAddress);
    if (args.fromDate || args.toDate) {
      where.occurredAt = {};
      if (args.fromDate) where.occurredAt.gte = args.fromDate;
      // Excluida: es el inicio del día siguiente al último que se quiere ver.
      if (args.toDate) where.occurredAt.lt = args.toDate;
    }

    const rows = await this.admin.securityEvent.findMany({
      where,
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;

    return { items: await this.withTenants(items), nextCursor };
  }

  /** A qué negocio se refiere cada evento (por su identificador o por el detalle). */
  async withTenants(rows: SecurityEvent[]): Promise<SecurityEventWithTenant[]> {
    const slugs = new Set<string>();
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.tenantSlugAttempted) slugs.add(row.tenantSlugAttempted);
      const id = metadataTenantId(row.rawMetadata);
      if (id) ids.add(id);
    }
    const tenants =
      slugs.size > 0 || ids.size > 0
        ? await this.admin.tenant.findMany({
            where: {
              deletedAt: null,
              OR: [{ slug: { in: [...slugs] } }, { id: { in: [...ids] } }],
            },
            select: { id: true, name: true, slug: true },
          })
        : [];
    return rows.map((row) => {
      const id = metadataTenantId(row.rawMetadata);
      const match = tenants.find((t) => t.id === id || t.slug === row.tenantSlugAttempted);
      return { ...row, tenant: match ? { id: match.id, name: match.name } : null };
    });
  }

  /**
   * Borra eventos con `occurred_at < now() - INTERVAL 'X days'`. Default 90.
   * Usado por el cron diario `security-events.cleanup`.
   */
  async cleanup(olderThanDays: number = 90): Promise<{ deleted: number }> {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
    const result = await this.admin.securityEvent.deleteMany({
      where: { occurredAt: { lt: cutoff } },
    });
    return { deleted: result.count };
  }

  /** Las IP con al menos `threshold` fallos desde `since`. */
  async failingIps(since: Date, threshold: number): Promise<Array<{ ip: string; count: number }>> {
    const rows = await this.admin.securityEvent.groupBy({
      by: ['ipAddress'],
      where: {
        occurredAt: { gte: since },
        ipAddress: { not: null },
        ...failuresWhere(IP_FAILURE_EVENT_TYPES),
      },
      _count: { _all: true },
      having: { ipAddress: { _count: { gte: threshold } } },
    });
    return rows.map((r) => ({ ip: r.ipAddress!, count: r._count._all }));
  }

  /**
   * Lo que ahora mismo merece un aviso en la ventana de fuerza bruta. Lo usan
   * el escáner de alertas y el panel, para que digan lo mismo.
   */
  async activeSignals(threshold: number, windowMinutes: number): Promise<SecuritySignal[]> {
    const cutoff = new Date(Date.now() - windowMinutes * 60_000);
    const since = { gte: cutoff };
    const [emails, ips, single, blocks] = await Promise.all([
      this.admin.securityEvent.groupBy({
        by: ['emailAttempted'],
        where: {
          occurredAt: since,
          emailAttempted: { not: null },
          ...failuresWhere(EMAIL_FAILURE_EVENT_TYPES),
        },
        _count: { _all: true },
        having: { emailAttempted: { _count: { gte: threshold } } },
      }),
      // Por IP también cuenta el tenant inexistente: indica un barrido de slugs.
      this.admin.securityEvent.groupBy({
        by: ['ipAddress'],
        where: {
          occurredAt: since,
          ipAddress: { not: null },
          ...failuresWhere(IP_FAILURE_EVENT_TYPES),
        },
        _count: { _all: true },
        having: { ipAddress: { _count: { gte: threshold } } },
      }),
      // Una sola sesión reutilizada o recuperada ya es grave: no espera al umbral.
      this.admin.securityEvent.groupBy({
        by: ['eventType', 'emailAttempted'],
        where: {
          occurredAt: since,
          eventType: { in: ['refresh_token_reuse', 'session_recovered'] },
          emailAttempted: { not: null },
        },
        _count: { _all: true },
      }),
      this.admin.securityBlock.findMany({
        where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        select: { kind: true, value: true },
      }),
    ]);
    const isBlocked = (kind: 'email' | 'ip', value: string) =>
      blocks.some((b) => b.kind === kind && b.value === value);
    return [
      ...single.map((g) => ({
        kind: g.eventType === 'session_recovered' ? ('recovered' as const) : ('reuse' as const),
        identifier: g.emailAttempted!,
        count: g._count._all,
        blocked: false,
      })),
      ...emails.map((g) => ({
        kind: 'email' as const,
        identifier: g.emailAttempted!,
        count: g._count._all,
        blocked: isBlocked('email', g.emailAttempted!),
      })),
      ...ips.map((g) => ({
        kind: 'ip' as const,
        identifier: g.ipAddress!,
        count: g._count._all,
        blocked: isBlocked('ip', normalizeIp(g.ipAddress!)),
      })),
    ];
  }

  /**
   * Agrega los eventos del periodo para el panel. Las alertas activas se miden
   * como el escáner: en los últimos `bruteForceWindowMinutes`, no en todo el
   * periodo que se está viendo. Horas enteras o días de España.
   */
  async stats(args: StatsArgs): Promise<SecurityEventStatsResult> {
    return this.statsCache.get(`${args.windowHours}|${args.bucket}`, () => this.computeStats(args));
  }

  private async computeStats(args: StatsArgs): Promise<SecurityEventStatsResult> {
    const buckets = bucketStarts(args.windowHours, args.bucket);
    const since = buckets[0]!;
    const topLimit = args.topLimit ?? 10;
    const inPeriod = { occurredAt: { gte: since } };
    const truncated =
      args.bucket === 'hour'
        ? Prisma.sql`date_trunc('hour', occurred_at AT TIME ZONE 'UTC')`
        : Prisma.sql`date_trunc('day', occurred_at AT TIME ZONE 'Europe/Madrid')`;

    const [active, total, byTypeRaw, topEmailsRaw, topIpsRaw, distinct, seriesRows, loginRows] =
      await Promise.all([
        this.activeSignals(args.bruteForceThreshold, args.bruteForceWindowMinutes),
        this.admin.securityEvent.count({ where: inPeriod }),
        this.admin.securityEvent.groupBy({
          by: ['eventType'],
          where: inPeriod,
          _count: { _all: true },
          orderBy: { _count: { eventType: 'desc' } },
        }),
        // La columna dice «Fallos»: ni bloqueos ni sesiones reutilizadas.
        this.admin.securityEvent.groupBy({
          by: ['emailAttempted'],
          where: {
            ...inPeriod,
            emailAttempted: { not: null },
            ...failuresWhere(EMAIL_FAILURE_EVENT_TYPES),
          },
          _count: { _all: true },
          orderBy: { _count: { emailAttempted: 'desc' } },
          take: topLimit,
        }),
        this.admin.securityEvent.groupBy({
          by: ['ipAddress'],
          where: {
            ...inPeriod,
            ipAddress: { not: null },
            ...failuresWhere(IP_FAILURE_EVENT_TYPES),
          },
          _count: { _all: true },
          orderBy: { _count: { ipAddress: 'desc' } },
          take: topLimit,
        }),
        this.admin.$queryRaw<Array<{ count: bigint }>>`
          SELECT COUNT(DISTINCT ip_address)::bigint AS count
          FROM security_events
          WHERE occurred_at >= ${since}`,
        this.admin.$queryRaw<Array<{ bucket: Date; count: bigint }>>`
          SELECT ${truncated} AS bucket, COUNT(*)::bigint AS count
          FROM security_events
          WHERE occurred_at >= ${since}
          GROUP BY 1`,
        // Con 2FA la entrada es `challenge.success`; el `login.success` que se
        // escribe después lleva `method` y no se cuenta otra vez.
        this.admin.$queryRaw<Array<{ bucket: Date; success: bigint; failed: bigint }>>`
          SELECT ${truncated} AS bucket,
                 COUNT(*) FILTER (
                   WHERE action = 'admin.2fa.challenge.success'
                      OR (action = 'admin.login.success' AND changes->>'method' IS NULL)
                 )::bigint AS success,
                 COUNT(*) FILTER (
                   WHERE action IN ('admin.login.failed', 'admin.2fa.challenge.failed')
                 )::bigint AS failed
          FROM super_admin_audit_logs
          WHERE occurred_at >= ${since}
            AND action IN ('admin.login.success', 'admin.login.failed',
                           'admin.2fa.challenge.success', 'admin.2fa.challenge.failed')
          GROUP BY 1`,
      ]);

    // La base devuelve la hora (UTC) o el día (de España) sin zona.
    const keyOfRow = (d: Date) => d.toISOString().slice(0, args.bucket === 'hour' ? 13 : 10);
    const keyOfStart = (d: Date) =>
      args.bucket === 'hour' ? d.toISOString().slice(0, 13) : isoToZonedParts(d.toISOString()).date;
    const series = new Map(seriesRows.map((r) => [keyOfRow(r.bucket), Number(r.count)]));
    const logins = new Map(loginRows.map((r) => [keyOfRow(r.bucket), r]));

    const flagged = (kind: 'email' | 'ip', identifier: string) =>
      active.some((a) => a.kind === kind && a.identifier === identifier);
    const topEmails = await this.tenantsOfEmails(
      topEmailsRaw.map((g) => ({
        email: g.emailAttempted!,
        count: g._count._all,
        exceedsThreshold: flagged('email', g.emailAttempted!),
      })),
      since,
    );

    return {
      windowHours: args.windowHours,
      bucket: args.bucket,
      bruteForceThreshold: args.bruteForceThreshold,
      bruteForceWindowMinutes: args.bruteForceWindowMinutes,
      total,
      uniqueIps: Number(distinct[0]?.count ?? 0),
      byEventType: byTypeRaw.map((g) => ({ eventType: g.eventType, count: g._count._all })),
      topEmails,
      topIps: topIpsRaw.map((g) => ({
        ip: g.ipAddress!,
        count: g._count._all,
        exceedsThreshold: flagged('ip', g.ipAddress!),
      })),
      timeseries:
        total === 0
          ? []
          : buckets.map((b) => ({
              bucket: b.toISOString(),
              count: series.get(keyOfStart(b)) ?? 0,
            })),
      adminLogins:
        loginRows.length === 0
          ? []
          : buckets.map((b) => {
              const row = logins.get(keyOfStart(b));
              return {
                bucket: b.toISOString(),
                success: Number(row?.success ?? 0),
                failed: Number(row?.failed ?? 0),
              };
            }),
      activeAlerts: active,
    };
  }

  /**
   * De qué negocio es cada email, para llevar a su ficha. Si los intentos
   * nombraban uno, ese; si no, el del usuario cuando solo está en uno. Con
   * varios no se adivina.
   */
  private async tenantsOfEmails<T extends { email: string }>(
    rows: T[],
    since: Date,
  ): Promise<Array<T & { tenantId: string | null; tenantName: string | null }>> {
    const emails = rows.map((r) => r.email);
    if (emails.length === 0) return [];
    const [attempted, users] = await Promise.all([
      this.admin.securityEvent.groupBy({
        by: ['emailAttempted', 'tenantSlugAttempted'],
        where: {
          occurredAt: { gte: since },
          emailAttempted: { in: emails },
          tenantSlugAttempted: { not: null },
        },
      }),
      this.admin.user.findMany({
        where: {
          email: { in: emails },
          isActive: true,
          tenant: { deletedAt: null, status: { not: 'cancelled' } },
        },
        select: { email: true, tenant: { select: { id: true, name: true } } },
      }),
    ]);
    const named = await this.admin.tenant.findMany({
      where: {
        deletedAt: null,
        slug: { in: attempted.map((a) => a.tenantSlugAttempted!) },
      },
      select: { id: true, name: true, slug: true },
    });
    return rows.map((row) => {
      const slugs = attempted
        .filter((a) => a.emailAttempted === row.email)
        .map((a) => a.tenantSlugAttempted);
      const bySlug = named.filter((t) => slugs.includes(t.slug));
      const byUser = users.filter((u) => u.email === row.email).map((u) => u.tenant);
      const candidates = bySlug.length > 0 ? bySlug : byUser;
      const only = candidates.length === 1 ? candidates[0]! : null;
      return { ...row, tenantId: only?.id ?? null, tenantName: only?.name ?? null };
    });
  }
}

function metadataTenantId(metadata: Prisma.JsonValue): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const id = metadata.tenantId;
  return typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** El inicio de cada hora (o de cada día de España) del periodo, hasta ahora. */
function bucketStarts(windowHours: number, bucket: 'hour' | 'day'): Date[] {
  const now = Date.now();
  if (bucket === 'hour') {
    const current = Math.floor(now / HOUR_MS) * HOUR_MS;
    return Array.from(
      { length: windowHours },
      (_, i) => new Date(current - (windowHours - 1 - i) * HOUR_MS),
    );
  }
  const days = Math.round(windowHours / 24);
  const today = isoToZonedParts(new Date(now).toISOString(), SPAIN).date;
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(`${today}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() - (days - 1 - i));
    return new Date(zonedWallTimeToIso(day.toISOString().slice(0, 10), '00:00', SPAIN));
  });
}

interface StatsArgs {
  windowHours: number;
  bucket: 'hour' | 'day';
  bruteForceThreshold: number;
  bruteForceWindowMinutes: number;
  topLimit?: number;
}

export interface SecurityEventStatsResult {
  windowHours: number;
  bucket: 'hour' | 'day';
  bruteForceThreshold: number;
  bruteForceWindowMinutes: number;
  total: number;
  uniqueIps: number;
  adminLogins: Array<{ bucket: string; success: number; failed: number }>;
  byEventType: Array<{ eventType: string; count: number }>;
  topEmails: Array<{
    email: string;
    count: number;
    exceedsThreshold: boolean;
    tenantId: string | null;
    tenantName: string | null;
  }>;
  topIps: Array<{ ip: string; count: number; exceedsThreshold: boolean }>;
  timeseries: Array<{ bucket: string; count: number }>;
  activeAlerts: SecuritySignal[];
}
