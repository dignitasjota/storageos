import { Injectable } from '@nestjs/common';
import {
  ADMIN_WEBHOOK_STATES,
  type AdminIncomingEventsDto,
  type AdminTenantWebhooksDto,
  type AdminWebhookHealthDto,
  type AdminWebhooksHealthDto,
  type AdminWebhookState,
  type AdminWebhookStorageDto,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { STUCK_AFTER_MS } from '../integrations/webhook-limits';

const DAY = 24 * 60 * 60_000;
const TOP_TENANTS = 10;
const RECENT_RUNS = 10;

interface HealthRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  name: string;
  url: string;
  paused_at: Date | null;
  failing_since: Date | null;
  delivered_7d: number;
  failed_7d: number;
  pending: number;
  stuck: number;
  last_success_at: Date | null;
  last_failure_at: Date | null;
  last_error: string | null;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);
const severity = (s: AdminWebhookState) => ADMIN_WEBHOOK_STATES.indexOf(s);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '—';
  }
}

function stateOf(r: HealthRow): AdminWebhookState {
  if (r.paused_at) return 'paused';
  if (r.failing_since) return 'failing';
  // Fallos anteriores a que se contara: siguen rotos si nada ha salido bien después.
  if (r.failed_7d > 0 && r.last_failure_at) {
    if (!r.last_success_at || r.last_success_at < r.last_failure_at) return 'failing';
  }
  if (r.stuck > 0) return 'stuck';
  return r.delivered_7d + r.failed_7d + r.pending > 0 ? 'ok' : 'idle';
}

/**
 * «Webhooks de los tenants»: cómo le va a cada uno y cuánto ocupa lo que se
 * guarda. Solo recuentos y el último error: nunca el contenido de los avisos.
 */
@Injectable()
export class AdminWebhooksService {
  constructor(private readonly admin: PrismaAdminService) {}

  /** Webhooks vivos de negocios que no se han dado de baja, los peores primero. */
  async health(now = new Date()): Promise<AdminWebhooksHealthDto> {
    const since = new Date(now.getTime() - 7 * DAY);
    const stuckBefore = new Date(now.getTime() - STUCK_AFTER_MS);
    const rows = await this.admin.$queryRaw<HealthRow[]>`
      WITH recent AS (
        SELECT webhook_id,
               count(*) FILTER (WHERE status = 'success')::int AS delivered,
               count(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM webhook_deliveries
        WHERE created_at >= ${since} AND COALESCE(payload->>'test', '') <> 'true'
        GROUP BY webhook_id
      ), waiting AS (
        SELECT webhook_id,
               count(*)::int AS pending,
               count(*) FILTER (WHERE scheduled_for < ${stuckBefore})::int AS stuck
        FROM webhook_deliveries
        WHERE status = 'pending'
        GROUP BY webhook_id
      )
      SELECT w.id, w.tenant_id, t.name AS tenant_name, w.name, w.url,
             w.paused_at, w.failing_since,
             COALESCE(recent.delivered, 0) AS delivered_7d,
             COALESCE(recent.failed, 0) AS failed_7d,
             COALESCE(waiting.pending, 0) AS pending,
             COALESCE(waiting.stuck, 0) AS stuck,
             ok.created_at AS last_success_at,
             ko.created_at AS last_failure_at,
             ko.error AS last_error
      FROM webhooks w
      JOIN tenants t ON t.id = w.tenant_id
        AND t.deleted_at IS NULL AND t.status <> 'cancelled'
      LEFT JOIN recent ON recent.webhook_id = w.id
      LEFT JOIN waiting ON waiting.webhook_id = w.id
      LEFT JOIN LATERAL (
        SELECT d.created_at FROM webhook_deliveries d
        WHERE d.webhook_id = w.id AND d.status = 'success'
        ORDER BY d.created_at DESC LIMIT 1
      ) ok ON true
      LEFT JOIN LATERAL (
        SELECT d.created_at, COALESCE(d.error_message, 'HTTP ' || d.status_code) AS error
        FROM webhook_deliveries d
        WHERE d.webhook_id = w.id AND d.status = 'failed'
          AND COALESCE(d.payload->>'test', '') <> 'true'
        ORDER BY d.created_at DESC LIMIT 1
      ) ko ON true
      WHERE w.is_active AND w.revoked_at IS NULL`;

    const byTenant = new Map<string, AdminTenantWebhooksDto>();
    for (const r of rows) {
      const hook: AdminWebhookHealthDto = {
        webhookId: r.id,
        name: r.name,
        host: hostOf(r.url),
        state: stateOf(r),
        pausedAt: iso(r.paused_at),
        failingSince: iso(r.failing_since),
        lastSuccessAt: iso(r.last_success_at),
        lastFailureAt: iso(r.last_failure_at),
        lastError: r.last_error?.slice(0, 200) ?? null,
        delivered7d: r.delivered_7d,
        failed7d: r.failed_7d,
        pending: r.pending,
        stuck: r.stuck,
      };
      const tenant = byTenant.get(r.tenant_id) ?? {
        tenantId: r.tenant_id,
        tenantName: r.tenant_name,
        state: 'idle' as AdminWebhookState,
        webhooks: [],
      };
      tenant.webhooks.push(hook);
      if (severity(hook.state) < severity(tenant.state)) tenant.state = hook.state;
      byTenant.set(r.tenant_id, tenant);
    }
    const tenants = [...byTenant.values()].sort(
      (a, b) =>
        severity(a.state) - severity(b.state) || a.tenantName.localeCompare(b.tenantName, 'es'),
    );
    for (const t of tenants) {
      t.webhooks.sort(
        (a, b) => severity(a.state) - severity(b.state) || a.name.localeCompare(b.name, 'es'),
      );
    }
    const all = tenants.flatMap((t) => t.webhooks);
    const sum = (pick: (w: AdminWebhookHealthDto) => number) =>
      all.reduce((total, w) => total + pick(w), 0);
    return {
      totals: {
        tenants: tenants.length,
        webhooks: all.length,
        paused: all.filter((w) => w.state === 'paused').length,
        failing: all.filter((w) => w.state === 'failing').length,
        pending: sum((w) => w.pending),
        stuck: sum((w) => w.stuck),
        delivered7d: sum((w) => w.delivered7d),
        failed7d: sum((w) => w.failed7d),
      },
      tenants,
    };
  }

  async storage(
    now = new Date(),
  ): Promise<Pick<AdminWebhookStorageDto, 'tableBytes' | 'topTenants' | 'incoming' | 'runs'>> {
    const [size] = await this.admin.$queryRaw<{ bytes: bigint }[]>`
      SELECT pg_total_relation_size('webhook_deliveries') AS bytes`;
    const topTenants = await this.admin.$queryRaw<
      { tenantId: string; tenantName: string; deliveries: number }[]
    >`
      SELECT t.id AS "tenantId", t.name AS "tenantName", c.deliveries
      FROM (
        SELECT tenant_id, count(*)::int AS deliveries
        FROM webhook_deliveries
        GROUP BY tenant_id
        ORDER BY count(*) DESC
        LIMIT ${TOP_TENANTS}::int
      ) c
      JOIN tenants t ON t.id = c.tenant_id
      ORDER BY c.deliveries DESC`;
    const runs = await this.admin.platformWebhookCleanupRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: RECENT_RUNS,
    });
    return {
      tableBytes: Number(size?.bytes ?? 0),
      topTenants,
      incoming: [await this.incoming('stripe', now), await this.incoming('gocardless', now)],
      runs: runs.map((r) => ({
        at: r.createdAt.toISOString(),
        automatic: r.automatic,
        retentionDays: r.retentionDays,
        deleted: r.deleted,
        durationMs: r.durationMs,
        error: r.errorMessage,
      })),
    };
  }

  /** Avisos de las pasarelas ya anotados (se guardan 30 días para no repetirlos). */
  private async incoming(
    provider: AdminIncomingEventsDto['provider'],
    now: Date,
  ): Promise<AdminIncomingEventsDto> {
    const ago = (ms: number) => new Date(now.getTime() - ms);
    // GoCardless anota por negocio; la tabla anterior guarda los de antes hasta
    // que la limpieza la vacía. Las tres tienen las mismas columnas que miramos.
    const tables = (
      provider === 'stripe'
        ? [this.admin.processedStripeEvent]
        : [this.admin.goCardlessTenantEvent, this.admin.processedGoCardlessEvent]
    ) as (typeof this.admin.processedStripeEvent)[];
    const stats = await Promise.all(
      tables.map(async (events) => ({
        total: await events.count(),
        last24h: await events.count({ where: { receivedAt: { gte: ago(DAY) } } }),
        last7d: await events.count({ where: { receivedAt: { gte: ago(7 * DAY) } } }),
        unfinished: await events.count({
          where: { completedAt: null, receivedAt: { lt: ago(10 * 60_000) } },
        }),
        last: await events.findFirst({
          orderBy: { receivedAt: 'desc' },
          select: { receivedAt: true },
        }),
      })),
    );
    const sum = (key: 'total' | 'last24h' | 'last7d' | 'unfinished') =>
      stats.reduce((acc, s) => acc + s[key], 0);
    const last = stats
      .flatMap((s) => (s.last ? [s.last.receivedAt] : []))
      .sort((a, b) => b.getTime() - a.getTime())[0];
    return {
      provider,
      total: sum('total'),
      last24h: sum('last24h'),
      last7d: sum('last7d'),
      unfinished: sum('unfinished'),
      lastReceivedAt: iso(last ?? null),
    };
  }
}
