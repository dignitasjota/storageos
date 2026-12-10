import { Injectable } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  DEFAULT_EMAIL_HEALTH_THRESHOLDS,
  EMAIL_HEALTH_WINDOW_DAYS,
  PLATFORM_EMAIL_KIND_INFO,
  emailHealthAlerts,
  emailHealthRow,
  emailProviderLabel,
  suggestEmailFix,
  type EmailHealthCounts,
  type EmailHealthThresholds,
  type EmailSuppressionDto,
  type PlatformEmailAddressDto,
  type PlatformEmailHealthAlertDto,
  type PlatformEmailHealthDto,
  type PlatformEmailHealthRowDto,
  type PlatformEmailKind,
  type UnblockEmailAddressResultDto,
  type UpdateEmailHealthSettingsInput,
} from '@storageos/shared';

import { TtlCache } from '../../common/cache/ttl-cache';
import { insensitiveEquals, normalizeEmail, sameEmail } from '../../common/insensitive-match';
import { platformNewsOptOutOf } from '../../common/marketing/platform-news-opt-out';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { BrevoBlockedContactsClient } from '../email/brevo-blocked-contacts.client';
import { SUPPRESSION_REASON_LABELS } from '../email/email-suppressions.service';
import { ADMIN_ALERT_KIND } from '../email/platform-email-log.service';

const MS_PER_DAY = 86_400_000;

/** Un fallo que la cola va a repetir: aún no cuenta (ni como enviado ni como fallido). */
const RETRYING_PREFIX = 'Intento %fallido, se reintentará%';

const emptyCounts = (): EmailHealthCounts => ({
  total: 0,
  sent: 0,
  delivered: 0,
  bounced: 0,
  failed: 0,
  complained: 0,
  suppressed: 0,
});

/** Suma una fila agrupada (estado, quejas, número) a los recuentos. */
function addTo(
  c: EmailHealthCounts,
  status: string,
  n: number,
  complained: number,
  retrying: number,
): void {
  c.total += n;
  // Los que siguen en cola (o se van a reintentar) no han salido aún.
  const inFlight =
    status === 'pending' ||
    status === 'processing' ||
    status === 'suppressed' ||
    status === 'skipped';
  if (status === 'suppressed' || status === 'skipped') c.suppressed += n;
  if (!inFlight) c.sent += n - retrying;
  if (status === 'delivered') c.delivered += n;
  if (status === 'bounced') c.bounced += n;
  if (status === 'failed') c.failed += n - retrying;
  c.complained += complained;
}

/**
 * Salud de la entrega de los correos (30 días) y ficha de una dirección de
 * «Correos enviados»: sus correos, si está bloqueada y por qué, si está de baja
 * de las novedades, la errata probable y desbloquearla (también en Brevo).
 */
@Injectable()
export class AdminEmailHealthService {
  /** El recuento recorre 30 días de dos tablas: «Hoy» lo pide a menudo. */
  private readonly cache = new TtlCache<PlatformEmailHealthDto>(
    process.env.NODE_ENV === 'test' ? 0 : 5 * 60_000,
  );

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly brevo: BrevoBlockedContactsClient,
  ) {}

  async thresholds(): Promise<EmailHealthThresholds> {
    const row = await this.admin.platformEmailSettings.findFirst({
      orderBy: { createdAt: 'asc' },
      select: {
        healthBouncePct: true,
        healthComplaintPct: true,
        healthFailurePct: true,
        healthMinVolume: true,
      },
    });
    if (!row) return { ...DEFAULT_EMAIL_HEALTH_THRESHOLDS };
    return {
      bouncePct: row.healthBouncePct,
      complaintPct: row.healthComplaintPct,
      failurePct: row.healthFailurePct,
      minVolume: row.healthMinVolume,
    };
  }

  async updateThresholds(input: UpdateEmailHealthSettingsInput): Promise<EmailHealthThresholds> {
    const data = {
      healthBouncePct: input.bouncePct,
      healthComplaintPct: input.complaintPct,
      healthFailurePct: input.failurePct,
      healthMinVolume: input.minVolume,
    };
    if ((await this.admin.platformEmailSettings.updateMany({ data })).count === 0) {
      await this.admin.platformEmailSettings.create({ data }).catch(async (err: unknown) => {
        // Otra petición lo creó a la vez (índice de registro único).
        if ((err as { code?: string }).code !== 'P2002') throw err;
        await this.admin.platformEmailSettings.updateMany({ data });
      });
    }
    this.cache.clear();
    return this.thresholds();
  }

  /** Avisos para «Hoy» (vacío si todo va bien). */
  async alerts(now = new Date()): Promise<PlatformEmailHealthAlertDto[]> {
    return (await this.health(now)).alerts;
  }

  health(now = new Date()): Promise<PlatformEmailHealthDto> {
    return this.cache.get('health', () => this.compute(now));
  }

  private async compute(now: Date): Promise<PlatformEmailHealthDto> {
    const since = new Date(now.getTime() - EMAIL_HEALTH_WINDOW_DAYS * MS_PER_DAY);
    const t = await this.thresholds();
    const [platformRows, tenantRows, tenantComplaints] = await Promise.all([
      this.admin.$queryRaw<
        Array<{
          provider: string;
          kind: string;
          status: string;
          n: bigint;
          complained: bigint;
          retrying: bigint;
        }>
      >(Prisma.sql`
        SELECT coalesce(provider, '') AS provider, coalesce(kind, '') AS kind, status,
               count(*) AS n,
               count(*) FILTER (WHERE complained_at IS NOT NULL) AS complained,
               count(*) FILTER (WHERE status = 'failed' AND error_message LIKE ${RETRYING_PREFIX}) AS retrying
          FROM platform_email_logs
         WHERE created_at >= ${since}
         GROUP BY 1, 2, 3`),
      this.admin.$queryRaw<Array<{ provider: string; status: string; n: bigint }>>(Prisma.sql`
        SELECT coalesce(provider, '') AS provider, status::text AS status, count(*) AS n
          FROM communications
         WHERE channel = 'email' AND created_at >= ${since}
         GROUP BY 1, 2`),
      // Las quejas a los correos de un tenant dejan su bloqueo comercial.
      this.admin.$queryRaw<Array<{ provider: string; n: bigint }>>(Prisma.sql`
        SELECT coalesce(provider, '') AS provider, count(*) AS n
          FROM email_suppressions
         WHERE reason = 'complaint' AND tenant_id IS NOT NULL AND created_at >= ${since}
         GROUP BY 1`),
    ]);

    const platform = emptyCounts();
    const byProvider = new Map<string, EmailHealthCounts>();
    const byKind = new Map<string, EmailHealthCounts>();
    for (const r of platformRows) {
      const n = Number(r.n);
      const complained = Number(r.complained);
      const retrying = Number(r.retrying);
      addTo(platform, r.status, n, complained, retrying);
      const p = byProvider.get(r.provider) ?? emptyCounts();
      addTo(p, r.status, n, complained, retrying);
      byProvider.set(r.provider, p);
      const k = byKind.get(r.kind) ?? emptyCounts();
      addTo(k, r.status, n, complained, retrying);
      byKind.set(r.kind, k);
    }
    const tenants = emptyCounts();
    const tenantsByProvider = new Map<string, EmailHealthCounts>();
    for (const r of tenantRows) {
      const n = Number(r.n);
      addTo(tenants, r.status, n, 0, 0);
      const p = tenantsByProvider.get(r.provider) ?? emptyCounts();
      addTo(p, r.status, n, 0, 0);
      tenantsByProvider.set(r.provider, p);
    }
    for (const r of tenantComplaints) {
      const n = Number(r.n);
      tenants.complained += n;
      const p = tenantsByProvider.get(r.provider);
      if (p) p.complained += n;
    }

    const platformRow = emailHealthRow(
      { key: 'platform', scope: 'platform', label: 'Correos de la plataforma' },
      platform,
      t,
    );
    const providerRows = providerRowsOf(byProvider, 'provider', '', t);
    const kindRows = [...byKind.entries()]
      .map(([kind, c]) =>
        emailHealthRow(
          {
            key: `kind:${kind || 'none'}`,
            scope: 'kind',
            label: kind
              ? (PLATFORM_EMAIL_KIND_INFO[kind as PlatformEmailKind]?.label ?? kind)
              : 'Sin tipo',
          },
          c,
          t,
        ),
      )
      .sort((a, b) => b.total - a.total);
    const tenantsRow = emailHealthRow(
      { key: 'tenants', scope: 'tenants', label: 'Correos de los tenants' },
      tenants,
      t,
    );
    const tenantProviderRows = providerRowsOf(
      tenantsByProvider,
      'tenants:provider',
      'Correos de los tenants · ',
      t,
    );
    // Un proveedor que lleva todos los correos del grupo repetiría el mismo
    // aviso que el total: solo avisa cuando hay más de uno con correos.
    const alertRows = [
      platformRow,
      ...providerRows.filter((r) => r.sent > 0 && r.sent < platformRow.sent),
      tenantsRow,
      ...tenantProviderRows.filter((r) => r.sent > 0 && r.sent < tenantsRow.sent),
    ];
    return {
      windowDays: EMAIL_HEALTH_WINDOW_DAYS,
      since: since.toISOString(),
      thresholds: t,
      platform: platformRow,
      byProvider: providerRows,
      byKind: kindRows,
      tenants: tenantsRow,
      tenantsByProvider: tenantProviderRows,
      alerts: emailHealthAlerts(alertRows, t),
    };
  }

  // ------------------------------------------------------------ dirección

  /** Ficha de una dirección (sin los correos, que se piden con `?recipient=`). */
  async address(
    rawEmail: string,
    opts: { hideAdminAlerts?: boolean } = {},
  ): Promise<PlatformEmailAddressDto> {
    const email = normalizeEmail(rawEmail);
    const logWhere: Prisma.PlatformEmailLogWhereInput = {
      recipient: email,
      ...(opts.hideAdminAlerts
        ? { OR: [{ kind: null }, { kind: { not: ADMIN_ALERT_KIND } }] }
        : {}),
    };
    const [suppressions, newsOptOut, users, billing, groups, complained, last] = await Promise.all([
      this.admin.emailSuppression.findMany({
        where: { email },
        include: { tenant: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      platformNewsOptOutOf(this.admin, email),
      this.admin.user.findMany({
        where: { email: insensitiveEquals(email), tenant: { deletedAt: null } },
        select: {
          id: true,
          email: true,
          fullName: true,
          role: true,
          isActive: true,
          emailVerifiedAt: true,
          tenantId: true,
          tenant: { select: { name: true } },
        },
        orderBy: { createdAt: 'asc' },
        take: 20,
      }),
      this.admin.tenant.findMany({
        where: { billingEmail: insensitiveEquals(email), deletedAt: null },
        select: { id: true, name: true, billingEmail: true },
        take: 20,
      }),
      this.admin.platformEmailLog.groupBy({
        by: ['status'],
        where: logWhere,
        _count: { _all: true },
      }),
      this.admin.platformEmailLog.count({ where: { ...logWhere, complainedAt: { not: null } } }),
      this.admin.platformEmailLog.findFirst({
        where: logWhere,
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    ]);
    const toDto = (r: (typeof suppressions)[number]): EmailSuppressionDto => ({
      id: r.id,
      email: r.email,
      tenantId: r.tenantId,
      tenantName: r.tenant?.name ?? null,
      scope: r.scope === 'marketing' ? 'marketing' : 'all',
      reason: r.reason,
      reasonLabel: SUPPRESSION_REASON_LABELS[r.reason] ?? r.reason,
      provider: r.provider,
      detail: r.detail,
      createdAt: r.createdAt.toISOString(),
    });
    const blocked = suppressions.find((s) => s.tenantId === null && s.scope === 'all');
    const count = (status: string) => groups.find((g) => g.status === status)?._count._all ?? 0;
    const suggestion = suggestEmailFix(email);
    return {
      email,
      suggestion: suggestion && suggestion !== email ? suggestion : null,
      blocked: blocked ? toDto(blocked) : null,
      tenantSuppressions: suppressions.filter((s) => s !== blocked).map(toDto),
      newsOptOut,
      // La base de datos compara sin mayúsculas a su manera: se confirma aquí.
      users: users
        .filter((u) => sameEmail(u.email, email))
        .map((u) => ({
          id: u.id,
          tenantId: u.tenantId,
          tenantName: u.tenant.name,
          fullName: u.fullName,
          role: u.role,
          isActive: u.isActive,
          emailVerified: u.emailVerifiedAt !== null,
        })),
      billingTenants: billing
        .filter((b) => sameEmail(b.billingEmail ?? '', email))
        .map((b) => ({ tenantId: b.id, tenantName: b.name })),
      counts: {
        total: groups.reduce((sum, g) => sum + g._count._all, 0),
        delivered: count('delivered'),
        bounced: count('bounced'),
        failed: count('failed'),
        suppressed: count('suppressed'),
        complained,
        lastAt: last?.createdAt.toISOString() ?? null,
      },
    };
  }

  /**
   * Quita el bloqueo total de una dirección (rebote permanente, email no
   * válido…) de nuestra lista y también en Brevo, que bloquea la dirección por
   * su cuenta: si no, seguiría rechazando los correos sin avisar. Los
   * bloqueos comerciales de un tenant (una queja a sus campañas) no se tocan:
   * son la voluntad del destinatario.
   */
  async unblock(rawEmail: string): Promise<UnblockEmailAddressResultDto> {
    const email = normalizeEmail(rawEmail);
    const removed = await this.admin.emailSuppression.deleteMany({
      where: { email, tenantId: null, scope: 'all' },
    });
    const brevo = await this.brevo.unblock(email);
    this.cache.clear();
    return { email, removed: removed.count, brevo };
  }

  /** Lo mismo para una fila de «Direcciones bloqueadas» (quitada por su id). */
  async unblockInBrevo(email: string): Promise<UnblockEmailAddressResultDto['brevo']> {
    return this.brevo.unblock(email);
  }
}

/** Filas por proveedor; las de proveedor vacío solo si algo salió (un fallo antes de elegirlo). */
function providerRowsOf(
  map: Map<string, EmailHealthCounts>,
  keyPrefix: string,
  labelPrefix: string,
  t: EmailHealthThresholds,
): PlatformEmailHealthRowDto[] {
  return [...map.entries()]
    .filter(([provider, c]) => provider !== '' || c.sent > 0)
    .map(([provider, c]) =>
      emailHealthRow(
        {
          key: `${keyPrefix}:${provider || 'none'}`,
          scope: 'provider',
          label: `${labelPrefix}${emailProviderLabel(provider || null)}`,
        },
        c,
        t,
      ),
    )
    .sort((a, b) => b.total - a.total);
}
