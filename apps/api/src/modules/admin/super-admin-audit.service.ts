import { isIP } from 'node:net';

import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type SuperAdminAuditLog } from '@storageos/database';

import {
  AUDIT_DETAIL_LOST,
  sanitizeAuditText,
  sanitizeAuditValue,
} from '../../common/audit-sanitize';
import { insensitiveContains } from '../../common/insensitive-match';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { SuperAdminAuditTenantOptionDto } from '@storageos/shared';

/** Argumentos para persistir una entrada de audit log del super admin. */
export interface RecordSuperAdminAuditArgs {
  superAdminId?: string | null | undefined;
  action: string;
  targetType?: string | null | undefined;
  targetId?: string | null | undefined;
  targetTenantId?: string | null | undefined;
  changes?: Record<string, unknown> | null | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

/** Filtros para listar audit logs. */
export interface ListSuperAdminAuditLogsArgs {
  /** `null` = solo las entradas sin autor (el sistema o alguien sin sesión). */
  superAdminId?: string | null | undefined;
  action?: string | undefined;
  targetTenantId?: string | undefined;
  fromDate?: Date | undefined;
  /** Excluida: es el inicio del día siguiente al último que se quiere ver. */
  toDate?: Date | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

/** Forma del row con el super admin incluido (para denormalizar email). */
export type SuperAdminAuditLogWithActor = SuperAdminAuditLog & {
  superAdmin: { email: string; fullName: string } | null;
};

export type SuperAdminAuditLogDescribed = SuperAdminAuditLogWithActor & {
  targetName: string | null;
  targetTenantName: string | null;
  targetTenantGone: boolean;
};

export interface ListSuperAdminAuditLogsResult {
  items: SuperAdminAuditLogDescribed[];
  nextCursor: string | null;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOUR = 3_600_000;

/**
 * Se emite con cada acción anotada (con `RecordSuperAdminAuditArgs`). Lo escuchan
 * los avisos de cuenta: no leen el registro, se enteran al escribirlo.
 */
export const SUPER_ADMIN_ACTION_EVENT = 'platform.super_admin_action';

/** Entradas fallidas de alguien sin cuenta que se guardan por IP y hora. */
export const ANONYMOUS_FAILURES_PER_HOUR = 30;

/**
 * Persiste y consulta audit logs globales del super admin (Fase 12A.3).
 *
 * Las acciones del super admin (login, 2FA, impersonation, suspend/reactivate
 * de tenants, etc.) no pueden ir a `audit_logs` porque esa tabla requiere
 * `tenant_id NOT NULL`. Esta tabla es global (sin RLS) y solo es accesible
 * via `PrismaAdminService`. El endpoint `/admin/audit-logs` la expone al
 * super admin.
 *
 * `record()` no lanza: el panel no se rompe porque la auditoría no esté
 * disponible. Pero no la pierde en silencio: reintenta sin el detalle y avisa
 * al super admin. Lo que entrega datos sensibles usa `recordRequired()`, que sí
 * lanza: sin entrada en el registro no se entrega nada.
 *
 * El registro es solo un registro: ninguna regla de negocio debe leerlo.
 */
@Injectable()
export class SuperAdminAuditService {
  private readonly logger = new Logger(SuperAdminAuditService.name);
  private lastFailureNotice = 0;
  private readonly anonymousFailures = new Map<string, number[]>();
  private readonly recentViews = new Map<string, number>();

  constructor(
    private readonly admin: PrismaAdminService,
    @Inject(EventEmitter2) private readonly events?: EventEmitter2,
  ) {}

  /** Persiste una entrada. Devuelve `false` si no se ha podido guardar nada. */
  async record(args: RecordSuperAdminAuditArgs): Promise<boolean> {
    if (this.isAnonymousNoise(args) || this.isRepeatedView(args)) return true;
    const saved = await this.persist(args);
    // Aunque no se haya podido guardar: la acción ha ocurrido igual.
    try {
      await this.events?.emitAsync(SUPER_ADMIN_ACTION_EVENT, args);
    } catch (err) {
      this.logger.error(`Aviso de ${args.action}: ${(err as Error).message}`);
    }
    return saved;
  }

  private async persist(args: RecordSuperAdminAuditArgs): Promise<boolean> {
    const action = sanitizeAuditText(args.action);
    const superAdminId = uuidOrNull(args.superAdminId);
    const targetId = uuidOrNull(args.targetId);
    const targetTenantId = uuidOrNull(args.targetTenantId);
    const ipAddress = args.ipAddress && isIP(args.ipAddress) ? args.ipAddress : null;
    // Un identificador que no es un UUID (cola, slug…) rompería la inserción:
    // se guarda en el detalle.
    const invalid: Record<string, unknown> = {};
    if (args.targetId && !targetId) invalid.targetId = args.targetId;
    if (args.targetTenantId && !targetTenantId) invalid.targetTenantId = args.targetTenantId;
    if (args.ipAddress && !ipAddress) invalid.ipAddress = args.ipAddress;
    const changes =
      Object.keys(invalid).length > 0 ? { ...(args.changes ?? {}), invalid } : args.changes;
    const base = {
      action,
      targetType: args.targetType ? sanitizeAuditText(args.targetType) : null,
      targetId,
      targetTenantId,
    };

    try {
      const actor = superAdminId
        ? await this.admin.superAdmin.findUnique({
            where: { id: superAdminId },
            select: { fullName: true, email: true },
          })
        : null;
      await this.admin.superAdminAuditLog.create({
        data: {
          ...base,
          superAdminId,
          // Copia del nombre: renombrar o borrar a alguien no cambia el pasado.
          actorName: actor?.fullName ?? null,
          actorEmail: actor?.email ?? null,
          // Prisma diferencia null SQL vs JsonNull: usamos DbNull para que
          // la columna quede NULL en SQL (no el JSON literal `null`).
          changes:
            changes === undefined || changes === null
              ? Prisma.DbNull
              : (sanitizeAuditValue(changes) as Prisma.InputJsonValue),
          ipAddress,
          userAgent: args.userAgent ? sanitizeAuditText(args.userAgent) : null,
        },
      });
      return true;
    } catch (err) {
      this.logger.error(
        `No se pudo persistir super_admin_audit_log ${action}: ${(err as Error).message}`,
      );
    }
    // Sin el detalle, la IP ni el navegador (y, si hace falta, sin autor): lo
    // que importa es que conste.
    let saved = false;
    for (const author of superAdminId ? [superAdminId, null] : [null]) {
      try {
        await this.admin.superAdminAuditLog.create({
          data: { ...base, superAdminId: author, changes: { ...AUDIT_DETAIL_LOST } },
        });
        saved = true;
        break;
      } catch (err) {
        this.logger.error(
          `Tampoco se pudo guardar sin detalle ${action}: ${(err as Error).message}`,
        );
      }
    }
    await this.noticeFailure(action, saved);
    return saved;
  }

  /** Como `record`, pero sin entrada en el registro no se sigue (503). */
  async recordRequired(args: RecordSuperAdminAuditArgs): Promise<void> {
    if (await this.record(args)) return;
    throw new ServiceUnavailableException({
      code: 'audit_unavailable',
      message:
        'No se ha podido anotar esta consulta en el registro de acciones, así que no se entrega. Inténtalo de nuevo en un momento.',
    });
  }

  /** Un comercial abre y edita la misma ficha sin parar: una entrada por hora. */
  private isRepeatedView(args: RecordSuperAdminAuditArgs): boolean {
    if (args.action !== 'admin.sales.account_viewed') return false;
    const key = `${args.superAdminId}:${args.targetTenantId}`;
    if ((this.recentViews.get(key) ?? 0) > Date.now()) return true;
    if (this.recentViews.size > 5_000) this.recentViews.clear();
    this.recentViews.set(key, Date.now() + HOUR);
    return false;
  }

  /** Alguien sin sesión no puede llenar el registro a base de entradas fallidas. */
  private isAnonymousNoise(args: RecordSuperAdminAuditArgs): boolean {
    if (args.action !== 'admin.login.failed' || args.superAdminId) return false;
    const key = args.ipAddress ?? '-';
    const since = Date.now() - HOUR;
    const recent = (this.anonymousFailures.get(key) ?? []).filter((t) => t > since);
    const noise = recent.length >= ANONYMOUS_FAILURES_PER_HOUR;
    if (!noise) recent.push(Date.now());
    if (this.anonymousFailures.size > 5_000) this.anonymousFailures.clear();
    this.anonymousFailures.set(key, recent);
    return noise;
  }

  /** Aviso en el panel (y al móvil) de que el registro está fallando; uno por hora. */
  private async noticeFailure(action: string, saved: boolean): Promise<void> {
    if (Date.now() - this.lastFailureNotice < HOUR) return;
    this.lastFailureNotice = Date.now();
    try {
      await this.admin.superAdminNotification.create({
        data: {
          type: 'system.attention',
          title: 'El registro de acciones está fallando',
          body: saved
            ? `Una acción (${action}) se ha anotado sin su detalle. Revisa los errores del servidor.`
            : `Una acción (${action}) no ha quedado anotada. Revisa los errores del servidor.`,
          link: '/admin/audit-logs',
        },
      });
    } catch (err) {
      this.lastFailureNotice = 0;
      this.logger.error(`No se pudo avisar del fallo del registro: ${(err as Error).message}`);
    }
  }

  /**
   * Lista entradas con paginacion cursor (occurredAt desc + id desc). El
   * cursor es el `id` de la ultima entrada de la pagina anterior. Limit
   * default 50, maximo 200.
   */
  async list(args: ListSuperAdminAuditLogsArgs): Promise<ListSuperAdminAuditLogsResult> {
    const limit = Math.min(Math.max(args.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

    if (args.fromDate && args.toDate && args.fromDate >= args.toDate) {
      throw new BadRequestException({
        code: 'invalid_date_range',
        message: 'La fecha «Desde» es posterior a «Hasta».',
      });
    }
    const where: Prisma.SuperAdminAuditLogWhereInput = {};
    if (args.superAdminId !== undefined) where.superAdminId = args.superAdminId;
    if (args.action) where.action = args.action;
    if (args.targetTenantId) where.targetTenantId = args.targetTenantId;
    if (args.fromDate || args.toDate) {
      where.occurredAt = {};
      if (args.fromDate) where.occurredAt.gte = args.fromDate;
      if (args.toDate) where.occurredAt.lt = args.toDate;
    }

    // La retención pudo borrar la fila del cursor: mejor decirlo que dar una
    // página vacía.
    if (
      args.cursor &&
      (await this.admin.superAdminAuditLog.count({ where: { id: args.cursor } })) === 0
    ) {
      throw new BadRequestException({
        code: 'cursor_expired',
        message: 'Esa página ya no existe. Vuelve a la primera.',
      });
    }

    const rows = await this.admin.superAdminAuditLog.findMany({
      where,
      include: {
        superAdmin: { select: { email: true, fullName: true } },
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;

    return { items: await this.describe(items), nextCursor };
  }

  /** Pone nombre a «sobre quién o qué» se actuó. */
  private async describe(
    rows: SuperAdminAuditLogWithActor[],
  ): Promise<SuperAdminAuditLogDescribed[]> {
    const idsOf = (...types: string[]) =>
      unique(rows.map((r) => (types.includes(r.targetType ?? '') ? r.targetId : null)));
    // Sin tipo, el id puede ser de una persona del equipo o de un negocio.
    const untyped = unique(rows.map((r) => (r.targetType ? null : r.targetId)));
    const load = <T>(ids: string[], query: () => PromiseLike<T[]>): PromiseLike<T[]> =>
      ids.length > 0 ? query() : Promise.resolve([]);

    const tenantIds = unique([
      ...rows.map((r) => r.targetTenantId),
      ...idsOf('tenant', 'Tenant'),
      ...untyped,
    ]);
    const adminIds = unique([...idsOf('super_admin', 'SuperAdmin', 'sales_rep'), ...untyped]);
    const invoiceIds = idsOf('platform_invoice');
    const couponIds = idsOf('platform_coupon', 'coupon');
    const planIds = idsOf('subscription_plan', 'plan');
    const addonIds = idsOf('subscription_addon', 'saas_addon', 'addon');
    const leadIds = idsOf('platform_lead', 'lead');
    const ticketIds = idsOf('support_ticket');
    const surveyIds = idsOf('nps_survey');
    const updateIds = idsOf('ProductUpdate');
    const announcementIds = idsOf('announcement');

    const [
      tenants,
      admins,
      invoices,
      coupons,
      plans,
      addons,
      leads,
      tickets,
      surveys,
      updates,
      announcements,
    ] = await Promise.all([
      load(tenantIds, () =>
        this.admin.tenant.findMany({
          where: { id: { in: tenantIds } },
          select: { id: true, name: true, status: true, deletedAt: true },
        }),
      ),
      load(adminIds, () =>
        this.admin.superAdmin.findMany({
          where: { id: { in: adminIds } },
          select: { id: true, fullName: true },
        }),
      ),
      load(invoiceIds, () =>
        this.admin.platformInvoice.findMany({
          where: { id: { in: invoiceIds } },
          select: { id: true, fullNumber: true },
        }),
      ),
      load(couponIds, () =>
        this.admin.platformCoupon.findMany({
          where: { id: { in: couponIds } },
          select: { id: true, code: true },
        }),
      ),
      load(planIds, () =>
        this.admin.subscriptionPlan.findMany({
          where: { id: { in: planIds } },
          select: { id: true, name: true },
        }),
      ),
      load(addonIds, () =>
        this.admin.subscriptionAddon.findMany({
          where: { id: { in: addonIds } },
          select: { id: true, name: true },
        }),
      ),
      load(leadIds, () =>
        this.admin.platformLead.findMany({
          where: { id: { in: leadIds } },
          select: { id: true, companyName: true, contactName: true, email: true },
        }),
      ),
      load(ticketIds, () =>
        this.admin.supportTicket.findMany({
          where: { id: { in: ticketIds } },
          select: { id: true, subject: true },
        }),
      ),
      load(surveyIds, () =>
        this.admin.platformNpsSurvey.findMany({
          where: { id: { in: surveyIds } },
          select: { id: true, name: true },
        }),
      ),
      load(updateIds, () =>
        this.admin.productUpdate.findMany({
          where: { id: { in: updateIds } },
          select: { id: true, title: true },
        }),
      ),
      load(announcementIds, () =>
        this.admin.platformAnnouncement.findMany({
          where: { id: { in: announcementIds } },
          select: { id: true, subject: true },
        }),
      ),
    ]);

    const tenantBy = new Map(tenants.map((t) => [t.id, t]));
    const names = new Map<string, string>([
      ...tenants.map((t) => [t.id, t.name] as [string, string]),
      ...admins.map((a) => [a.id, a.fullName] as [string, string]),
      ...invoices.map((i) => [i.id, `Factura ${i.fullNumber}`] as [string, string]),
      ...coupons.map((c) => [c.id, `Cupón ${c.code}`] as [string, string]),
      ...plans.map((p) => [p.id, `Plan ${p.name}`] as [string, string]),
      ...addons.map((a) => [a.id, `Extra ${a.name}`] as [string, string]),
      ...leads.map(
        (l) => [l.id, l.companyName ?? l.contactName ?? l.email ?? 'Lead'] as [string, string],
      ),
      ...tickets.map((t) => [t.id, `Ticket «${t.subject}»`] as [string, string]),
      ...surveys.map((s) => [s.id, `Encuesta «${s.name}»`] as [string, string]),
      ...updates.map((u) => [u.id, `Novedad «${u.title}»`] as [string, string]),
      ...announcements.map((a) => [a.id, `Anuncio «${a.subject}»`] as [string, string]),
    ]);

    return rows.map((r) => {
      const tenant = r.targetTenantId ? tenantBy.get(r.targetTenantId) : undefined;
      return {
        ...r,
        targetName: (r.targetId ? names.get(r.targetId) : undefined) ?? nameFromChanges(r.changes),
        targetTenantName: tenant?.name ?? null,
        targetTenantGone: !!tenant && (!!tenant.deletedAt || tenant.status === 'cancelled'),
      };
    });
  }

  /**
   * Buscador del filtro por tenant. A diferencia del buscador general, incluye
   * los dados de baja y los anonimizados: son de los que más se pregunta.
   */
  async searchTenants(args: {
    search?: string | undefined;
    id?: string | undefined;
  }): Promise<SuperAdminAuditTenantOptionDto[]> {
    const search = args.search?.trim().slice(0, 100) ?? '';
    if (!args.id && search.length < 2) return [];
    const rows = await this.admin.tenant.findMany({
      where: args.id
        ? { id: args.id }
        : { OR: [{ name: insensitiveContains(search) }, { slug: insensitiveContains(search) }] },
      select: { id: true, name: true, slug: true, status: true, deletedAt: true },
      orderBy: { name: 'asc' },
      take: 15,
    });
    return rows.map((t) => ({
      id: t.id,
      name: t.name,
      slug: t.slug,
      gone: !!t.deletedAt || t.status === 'cancelled',
    }));
  }
}

function uuidOrNull(value: string | null | undefined): string | null {
  return value && UUID.test(value) ? value : null;
}

function unique(ids: (string | null | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => !!id))];
}

/** Cuando ya no existe la fila (un bloqueo quitado, una cola…), lo que diga el detalle. */
function nameFromChanges(changes: unknown): string | null {
  if (!changes || typeof changes !== 'object') return null;
  const c = changes as Record<string, unknown>;
  if (typeof c.targetLabel === 'string') return c.targetLabel;
  if (c.target && typeof c.target === 'object') {
    const values = Object.values(c.target as Record<string, unknown>).filter(
      (v): v is string => typeof v === 'string' && !UUID.test(v),
    );
    if (values.length > 0) return values.join(' · ');
  }
  return null;
}
