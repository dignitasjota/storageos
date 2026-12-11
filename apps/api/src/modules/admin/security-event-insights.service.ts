import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type SecurityEvent } from '@storageos/database';

import { emailEquals, sameEmail } from '../../common/insensitive-match';
import { normalizeIp } from '../../common/security/normalize-ip';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { SecurityEventsService } from '../security-events/security-events.service';

import { toSecurityEventDto } from './security-event.mapper';

import type {
  SecurityEventDetailDto,
  SecurityEventGroupBy,
  SecurityEventGroupDetailDto,
  SecurityEventGroupDetailInput,
  SecurityEventGroupDto,
  SecurityEventGroupsDto,
  SecurityEventGroupsInput,
  SecurityEventTypeValue,
  SecurityPersonDto,
} from '@storageos/shared';

const PAGE = 30;
const EVENTS_SHOWN = 20;
const LISTED = 10;

type Filters = Omit<SecurityEventGroupsInput, 'page'>;

/** La columna por la que se agrupa, como texto. */
function keyColumn(by: SecurityEventGroupBy): Prisma.Sql {
  return by === 'ip' ? Prisma.sql`host(e.ip_address)` : Prisma.sql`lower(e.email_attempted)`;
}

/**
 * Los filtros de la lista, en SQL. El email se busca con `strpos`: sin
 * comodines que escapar.
 */
function whereOf(f: Filters): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    f.by === 'ip'
      ? Prisma.sql`e.ip_address IS NOT NULL`
      : Prisma.sql`e.email_attempted IS NOT NULL`,
  ];
  if (f.eventType) parts.push(Prisma.sql`e.event_type = ${f.eventType}::security_event_type`);
  if (f.emailAttempted) {
    parts.push(Prisma.sql`strpos(lower(e.email_attempted), ${f.emailAttempted}) > 0`);
  }
  if (f.ipAddress) parts.push(Prisma.sql`e.ip_address = ${normalizeIp(f.ipAddress)}::inet`);
  if (f.fromDate) parts.push(Prisma.sql`e.occurred_at >= ${f.fromDate}`);
  if (f.toDate) parts.push(Prisma.sql`e.occurred_at < ${f.toDate}`);
  return Prisma.join(parts, ' AND ');
}

/** Eventos agrupados por IP o email, y el detalle de uno. Solo lectura. */
@Injectable()
export class SecurityEventInsightsService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly events: SecurityEventsService,
  ) {}

  async groups(input: SecurityEventGroupsInput): Promise<SecurityEventGroupsDto> {
    const key = keyColumn(input.by);
    const where = whereOf(input);
    const rows = await this.admin.$queryRaw<
      Array<{
        key: string;
        count: number;
        first_at: Date;
        last_at: Date;
        emails: number;
        ips: number;
        tenants: number;
      }>
    >`
      SELECT ${key} AS key,
             COUNT(*)::int AS count,
             MIN(e.occurred_at) AS first_at,
             MAX(e.occurred_at) AS last_at,
             COUNT(DISTINCT lower(e.email_attempted))::int AS emails,
             COUNT(DISTINCT e.ip_address)::int AS ips,
             COUNT(DISTINCT COALESCE(s.id, m.id))::int AS tenants
      FROM security_events e
      LEFT JOIN tenants s ON s.slug = e.tenant_slug_attempted AND s.deleted_at IS NULL
      LEFT JOIN tenants m ON m.id::text = e.raw_metadata->>'tenantId' AND m.deleted_at IS NULL
      WHERE ${where}
      GROUP BY 1
      ORDER BY MAX(e.occurred_at) DESC, 1
      LIMIT ${PAGE + 1} OFFSET ${input.page * PAGE}`;
    const page = rows.slice(0, PAGE);
    const types =
      page.length === 0
        ? []
        : await this.admin.$queryRaw<
            Array<{ key: string; type: SecurityEventTypeValue; count: number }>
          >`
            SELECT ${key} AS key, e.event_type::text AS type, COUNT(*)::int AS count
            FROM security_events e
            WHERE ${where} AND ${key} IN (${Prisma.join(page.map((r) => r.key))})
            GROUP BY 1, 2
            ORDER BY 3 DESC`;
    const items: SecurityEventGroupDto[] = page.map((r) => ({
      key: r.key,
      count: r.count,
      firstAt: r.first_at.toISOString(),
      lastAt: r.last_at.toISOString(),
      distinctEmails: r.emails,
      distinctIps: r.ips,
      distinctTenants: r.tenants,
      types: types
        .filter((t) => t.key === r.key)
        .map((t) => ({ eventType: t.type, count: t.count })),
    }));
    return { items, nextPage: rows.length > PAGE ? input.page + 1 : null };
  }

  async groupDetail(input: SecurityEventGroupDetailInput): Promise<SecurityEventGroupDetailDto> {
    const value = input.by === 'ip' ? normalizeIp(input.key) : input.key.toLowerCase();
    // Una IP mal escrita no es una consulta: sin esto Postgres respondería 500.
    const match =
      input.by === 'ip'
        ? Prisma.sql`host(e.ip_address) = ${value}`
        : Prisma.sql`lower(e.email_attempted) = ${value}`;
    const where = Prisma.sql`${whereOf(input)} AND ${match}`;
    const other = keyColumn(input.by === 'ip' ? 'email' : 'ip');
    const [ids, totals, browsers, related] = await Promise.all([
      this.admin.$queryRaw<Array<{ id: string }>>`
        SELECT e.id FROM security_events e WHERE ${where}
        ORDER BY e.occurred_at DESC, e.id DESC LIMIT ${EVENTS_SHOWN}`,
      this.admin.$queryRaw<Array<{ total: number }>>`
        SELECT COUNT(*)::int AS total FROM security_events e WHERE ${where}`,
      this.admin.$queryRaw<Array<{ userAgent: string; count: number }>>`
        SELECT e.user_agent AS "userAgent", COUNT(*)::int AS count
        FROM security_events e WHERE ${where} AND e.user_agent IS NOT NULL
        GROUP BY 1 ORDER BY 2 DESC LIMIT ${LISTED}`,
      this.admin.$queryRaw<Array<{ value: string; count: number }>>`
        SELECT ${other} AS value, COUNT(*)::int AS count
        FROM security_events e WHERE ${where} AND ${other} IS NOT NULL
        GROUP BY 1 ORDER BY 2 DESC LIMIT ${LISTED}`,
    ]);
    const rows = await this.admin.securityEvent.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    });
    const events = (await this.events.withTenants(rows)).map(toSecurityEventDto);
    const tenants = new Map<string, string>();
    for (const e of events) if (e.tenantId) tenants.set(e.tenantId, e.tenantName ?? '');
    return {
      browsers,
      tenants: [...tenants].map(([id, name]) => ({ id, name })),
      people: await this.peopleOf(rows),
      related,
      events,
      total: totals[0]?.total ?? 0,
    };
  }

  async detail(id: string): Promise<SecurityEventDetailDto> {
    const row = await this.admin.securityEvent.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({ code: 'event_not_found', message: 'Evento no encontrado' });
    }
    const sameIp = row.ipAddress ? { ipAddress: row.ipAddress, id: { not: row.id } } : null;
    const [others, total] = sameIp
      ? await Promise.all([
          this.admin.securityEvent.findMany({
            where: sameIp,
            orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
            take: LISTED,
          }),
          this.admin.securityEvent.count({ where: sameIp }),
        ])
      : [[], 0];
    const [event, ...rest] = await this.events.withTenants([row, ...others]);
    return {
      event: toSecurityEventDto(event!),
      people: await this.peopleOf([row]),
      sameIp: { total, events: rest.map(toSecurityEventDto) },
    };
  }

  /**
   * Las cuentas a las que se refieren: por el identificador guardado o por el
   * email (en el negocio que se intentó, si el evento lo dice).
   */
  private async peopleOf(rows: SecurityEvent[]): Promise<SecurityPersonDto[]> {
    const userIds = new Set<string>();
    const attempts = new Map<string, { email: string; slug: string | null; portal: boolean }>();
    for (const row of rows) {
      const meta = row.rawMetadata;
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        const id = meta.userId;
        if (typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) userIds.add(id);
      }
      if (row.emailAttempted && attempts.size < LISTED) {
        const email = row.emailAttempted.toLowerCase();
        const portal = row.eventType === 'portal_login_failed';
        attempts.set(`${email}|${row.tenantSlugAttempted ?? ''}|${portal}`, {
          email,
          slug: row.tenantSlugAttempted,
          portal,
        });
      }
    }
    const tenant = { select: { id: true, name: true } } as const;
    const userSelect = { id: true, fullName: true, email: true, role: true, tenant } as const;
    const found = new Map<string, SecurityPersonDto>();
    const addUser = (u: {
      id: string;
      fullName: string;
      email: string;
      role: string;
      tenant: { id: string; name: string };
    }) =>
      found.set(u.id, {
        kind: 'team',
        id: u.id,
        name: u.fullName,
        email: u.email,
        role: u.role,
        tenantId: u.tenant.id,
        tenantName: u.tenant.name,
      });
    if (userIds.size > 0) {
      const users = await this.admin.user.findMany({
        where: { id: { in: [...userIds] } },
        select: userSelect,
      });
      users.forEach(addUser);
    }
    for (const { email, slug, portal } of attempts.values()) {
      const inTenant = { tenant: { deletedAt: null, ...(slug ? { slug } : {}) } };
      if (portal) {
        const customers = await this.admin.customer.findMany({
          where: { email: emailEquals(email), deletedAt: null, ...inTenant },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            companyName: true,
            email: true,
            tenant,
          },
          take: LISTED,
        });
        for (const c of customers.filter((c) => sameEmail(c.email, email))) {
          found.set(c.id, {
            kind: 'customer',
            id: c.id,
            name: c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email!,
            email: c.email!,
            role: null,
            tenantId: c.tenant.id,
            tenantName: c.tenant.name,
          });
        }
        continue;
      }
      const [users, admins] = await Promise.all([
        this.admin.user.findMany({
          where: { email: emailEquals(email), ...inTenant },
          select: userSelect,
          take: LISTED,
        }),
        this.admin.superAdmin.findMany({
          where: { email: emailEquals(email) },
          select: { id: true, fullName: true, email: true, role: true },
        }),
      ]);
      users.filter((u) => sameEmail(u.email, email)).forEach(addUser);
      for (const a of admins.filter((a) => sameEmail(a.email, email))) {
        found.set(a.id, {
          kind: 'super_admin',
          id: a.id,
          name: a.fullName,
          email: a.email,
          role: a.role,
          tenantId: null,
          tenantName: null,
        });
      }
    }
    return [...found.values()].slice(0, LISTED);
  }
}
