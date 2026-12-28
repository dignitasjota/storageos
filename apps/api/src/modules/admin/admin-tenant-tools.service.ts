import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { hash as argonHash } from '@node-rs/argon2';
import { Prisma } from '@storageos/database';
import { isSimilarCompanyName, normalizeTaxId } from '@storageos/shared';

import { formatDateLong, formatEur } from '../../common/format';
import { insensitiveEquals } from '../../common/insensitive-match';
import {
  PLATFORM_TENANT_REGISTERED,
  type PlatformTenantRegisteredEvent,
} from '../../common/platform-lead-events';
import { UNAPPLIED_DEBIT_ITEM } from '../../common/sepa-remittance-guard';
import { AuthService } from '../auth/auth.service';
import { SessionsService } from '../auth/sessions.service';
import { InvoicesService } from '../billing/invoices.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { tenantUpcomingDebits, tenantUpcomingDebitsText } from '../sepa/live-debits';
import { CustomDomainCheckService } from '../users/custom-domain-check.service';

import { AdminTenantInteractionsService } from './admin-tenant-interactions.service';
import { anonymizeBlock, recentExportAt } from './anonymize-guards';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type {
  AdminAeatActionResultDto,
  AdminAnonymizePreviewDto,
  AdminCreateTenantInput,
  AdminCreateTenantResultDto,
  AdminSavedViewDto,
  AdminUserSessionDto,
  CreateAdminSavedViewInput,
  CustomDomainCheckDto,
  SnoozeRiskInput,
  AdminTenantDuplicateDto,
  TenantDuplicatesQuery,
} from '@storageos/shared';

interface Meta {
  superAdminId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Herramientas del super admin sobre los tenants que no son lectura de la
 * lista ni de la ficha: alta manual, vista previa de anonimizar, «ignorar»
 * en la lista de riesgo, comprobar el DNS del dominio propio, reenviar o
 * consultar facturas en la AEAT, sesiones de los usuarios y vistas guardadas.
 */
@Injectable()
export class AdminTenantToolsService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly auth: AuthService,
    private readonly sessions: SessionsService,
    private readonly invoices: InvoicesService,
    private readonly domains: CustomDomainCheckService,
    private readonly interactions: AdminTenantInteractionsService,
    private readonly audit: SuperAdminAuditService,
    private readonly events: EventEmitter2,
  ) {}

  private readonly logger = new Logger(AdminTenantToolsService.name);

  private async tenantOrThrow(tenantId: string) {
    const t = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!t || t.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    return t;
  }

  private trace(meta: Meta, action: string, tenantId: string | null, changes: object) {
    return this.audit.record({
      superAdminId: meta.superAdminId,
      action,
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: changes as Record<string, unknown>,
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  // ------------------------------------------------------------ alta manual

  /**
   * Da de alta un tenant con su propietario (venta asistida). La cuenta nace
   * con el email ya verificado y una contraseña que nadie conoce: el
   * propietario recibe un enlace para elegir la suya.
   */
  async createTenant(
    input: AdminCreateTenantInput,
    meta: Meta,
    opts: { leadId?: string | null } = {},
  ): Promise<AdminCreateTenantResultDto> {
    const plan = await this.admin.subscriptionPlan.findUnique({ where: { slug: input.planSlug } });
    // El plan gratuito ya no se ofrece.
    if (!plan?.isActive || plan.slug === 'free') {
      throw new BadRequestException({
        code: 'plan_not_active',
        message: 'Ese plan no está disponible',
      });
    }
    const { tenant, user } = await this.auth.createTenantAccount({
      tenantName: input.tenantName,
      ...(input.tenantSlug ? { tenantSlug: input.tenantSlug } : {}),
      email: input.ownerEmail,
      fullName: input.ownerName,
      passwordHash: await argonHash(randomBytes(32).toString('hex')),
      planSlug: plan.slug,
      trialDays: input.trialDays,
      emailVerified: true,
    });
    // El alta se hace aunque el correo no salga (dirección bloqueada): el panel
    // lo avisa para que se le dé el acceso por otra vía.
    const delivery = await this.auth
      .sendSetPasswordEmail(tenant.id, user.id)
      .catch((err: unknown) => ({
        sent: false,
        reason: err instanceof Error ? err.message : 'No se pudo enviar el correo',
      }));
    if (input.note) {
      await this.interactions.create({
        tenantId: tenant.id,
        superAdminId: meta.superAdminId,
        input: { type: 'note', content: input.note },
      });
    }
    await this.trace(meta, 'admin.tenant.created', tenant.id, {
      plan: plan.slug,
      trialDays: input.trialDays,
    });
    // Su lead (el de la ficha desde la que se crea, uno con su email o uno nuevo).
    await this.events
      .emitAsync(PLATFORM_TENANT_REGISTERED, {
        tenantId: tenant.id,
        tenantName: tenant.name,
        email: user.email,
        fullName: user.fullName,
        source: 'admin',
        leadId: opts.leadId ?? null,
        superAdminId: meta.superAdminId,
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
      } satisfies PlatformTenantRegisteredEvent)
      .catch((err: unknown) =>
        this.logger.warn(`[leads] alta del tenant ${tenant.id}: ${String(err)}`),
      );
    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      ownerEmail: user.email,
      emailSent: delivery.sent,
      emailError: delivery.reason,
    };
  }

  // ------------------------------------------------------- antes de anonimizar

  async anonymizePreview(tenantId: string): Promise<AdminAnonymizePreviewDto> {
    const tenant = await this.tenantOrThrow(tenantId);
    const [customers, users, activeContracts, invoicesKept, sub, mandate, connect] =
      await Promise.all([
        this.admin.customer.count({
          where: {
            tenantId,
            deletedAt: null,
            isTest: false,
            ownerId: null,
            platformTenantId: null,
          },
        }),
        this.admin.user.count({ where: { tenantId } }),
        this.admin.contract.count({
          where: { tenantId, deletedAt: null, status: { in: ['active', 'ending'] } },
        }),
        this.admin.invoice.count({ where: { tenantId, status: { notIn: ['draft'] } } }),
        this.admin.tenantSubscription.findUnique({
          where: { tenantId },
          select: { stripeSubscriptionId: true, billingMode: true },
        }),
        this.admin.platformSepaMandate.findFirst({
          where: { tenantId, status: 'active' },
          select: { id: true },
        }),
        this.admin.tenantStripeAccount.findUnique({
          where: { tenantId },
          select: { stripeAccountId: true },
        }),
      ]);
    const warnings: AdminAnonymizePreviewDto['warnings'] = [];
    if (sub?.stripeSubscriptionId) {
      warnings.push({
        code: 'stripe_subscription',
        message:
          'Sigue suscrito en Stripe y le seguirá cobrando: pásalo antes a pago manual en «Suscripción».',
      });
    }
    if (mandate) {
      warnings.push({
        code: 'sepa_mandate',
        message: 'Tiene un mandato SEPA activo con TrasterOS: se cancela.',
      });
    }
    // Adeudos de la domiciliación: los que están en una remesa sin confirmar
    // salen de ella; los cobrados se pueden reclamar 13 meses y la prueba del
    // mandato se conserva (sin enseñarla) hasta 14 meses después.
    const [pendingDebits, lastDebit] = await Promise.all([
      this.admin.platformSepaRemittanceItem.findMany({
        where: { tenantId, itemStatus: 'pending', remittance: { status: 'generated' } },
        select: { amount: true, remittance: { select: { collectionDate: true } } },
      }),
      this.admin.platformSepaMandate.findFirst({
        where: { tenantId, lastCollectedAt: { not: null }, evidencePurgedAt: null },
        orderBy: { lastCollectedAt: 'desc' },
        select: { lastCollectedAt: true },
      }),
    ]);
    if (pendingDebits.length > 0) {
      const total = pendingDebits.reduce((sum, d) => sum + Number(d.amount), 0);
      const dates = [
        ...new Set(pendingDebits.map((d) => formatDateLong(d.remittance.collectionDate))),
      ].join(', ');
      warnings.push({
        code: 'sepa_pending_debit',
        message: `Tiene ${pendingDebits.length === 1 ? 'un adeudo' : `${pendingDebits.length} adeudos`} por ${formatEur(total)} en una remesa SEPA sin confirmar (cargo el ${dates}): sale de la remesa al anonimizar. Si ya enviaste el fichero al banco, regenera la remesa antes de la fecha de cargo.`,
      });
    }
    if (lastDebit?.lastCollectedAt) {
      const since = new Date(Math.max(lastDebit.lastCollectedAt.getTime(), Date.now()));
      since.setUTCMonth(since.getUTCMonth() + 14);
      warnings.push({
        code: 'sepa_evidence_retained',
        message: `Le domiciliamos la cuota hasta el ${formatDateLong(lastDebit.lastCollectedAt)}: la prueba de su mandato (texto firmado, firma y cuenta) se conserva sin mostrarse hasta el ${formatDateLong(since)} por si reclama un adeudo, y después se borra sola.`,
      });
    }
    const unapplied = await this.admin.sepaRemittanceItem.count({
      where: { tenantId, ...UNAPPLIED_DEBIT_ITEM },
    });
    if (unapplied > 0) {
      warnings.push({
        code: 'customer_debits_unapplied',
        message: `El banco cobró a sus inquilinos ${unapplied === 1 ? 'un adeudo que sigue' : `${unapplied} adeudos que siguen`} sin aplicar ni resolver: puede que tenga que devolver ese dinero, y después ya no sabrá a quién.`,
      });
    }
    const customerDebits = await tenantUpcomingDebits(this.admin, tenantId);
    if (customerDebits) {
      warnings.push({
        code: 'customer_debits_pending',
        message: tenantUpcomingDebitsText(customerDebits),
      });
    }
    if (activeContracts > 0) {
      warnings.push({
        code: 'active_contracts',
        message: `Tiene ${activeContracts} contrato(s) activo(s) con sus inquilinos.`,
      });
    }
    if (connect) {
      warnings.push({
        code: 'stripe_connect',
        message:
          'Tiene su propia cuenta de Stripe conectada: se desconecta (la cuenta sigue en Stripe, a su nombre).',
      });
    }
    const gateways = await this.admin.gateway.findMany({
      where: { tenantId, publicKey: { not: null } },
      select: {
        name: true,
        controllers: {
          select: { doors: { select: { _count: { select: { syncEntries: true } } } } },
        },
      },
    });
    for (const g of gateways) {
      const codes = g.controllers.reduce(
        (n, c) => n + c.doors.reduce((m, d) => m + d._count.syncEntries, 0),
        0,
      );
      warnings.push({
        code: 'gateway_connected',
        message:
          `El gateway «${g.name}» está conectado${codes > 0 ? ` y tiene ${codes} ${codes === 1 ? 'código' : 'códigos'} en las puertas` : ''}. ` +
          'No se puede anonimizar con un gateway conectado: revoca antes los accesos para que se quiten de las controladoras y desconéctalo.',
      });
    }
    const [blocked, exportedAt] = await Promise.all([
      anonymizeBlock(this.admin, tenant),
      recentExportAt(this.admin, tenantId),
    ]);
    return {
      customers,
      users,
      activeContracts,
      invoicesKept,
      warnings,
      blocked,
      recentExportAt: exportedAt?.toISOString() ?? null,
    };
  }

  // ------------------------------------------------------------ en riesgo

  async snoozeRisk(
    tenantId: string,
    input: SnoozeRiskInput,
    meta: Meta,
  ): Promise<{ until: string }> {
    await this.tenantOrThrow(tenantId);
    const until = new Date(Date.now() + input.days * 86_400_000);
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: {
        riskSnoozedUntil: until,
        riskSnoozeReason: input.reason,
        // Solo esa sección: un impago o un fin de prueba nuevo sigue saliendo.
        riskSnoozedKind: input.kind ?? null,
      },
    });
    await this.trace(meta, 'admin.tenant.risk_snoozed', tenantId, {
      days: input.days,
      reason: input.reason,
      kind: input.kind ?? null,
    });
    return { until: until.toISOString() };
  }

  async unsnoozeRisk(tenantId: string, meta: Meta): Promise<void> {
    await this.tenantOrThrow(tenantId);
    await this.admin.tenant.update({
      where: { id: tenantId },
      data: { riskSnoozedUntil: null, riskSnoozeReason: null, riskSnoozedKind: null },
    });
    await this.trace(meta, 'admin.tenant.risk_unsnoozed', tenantId, {});
  }

  // ------------------------------------------------------- dominio propio

  async checkCustomDomain(tenantId: string): Promise<CustomDomainCheckDto> {
    await this.tenantOrThrow(tenantId);
    return this.domains.check(tenantId);
  }

  // ------------------------------------------------------------- AEAT

  async refreshAeat(invoiceId: string, meta: Meta): Promise<AdminAeatActionResultDto> {
    const tenantId = await this.invoiceTenant(invoiceId);
    const dto = await this.invoices.refreshAeatStatus(invoiceId, tenantId);
    await this.trace(meta, 'admin.invoice.aeat_refreshed', tenantId, { invoiceId });
    return {
      invoiceId,
      aeatStatus: dto.aeatStatus ?? null,
      message: 'Estado consultado en la AEAT.',
    };
  }

  async resendAeat(
    invoiceId: string,
    reason: string,
    meta: Meta,
  ): Promise<AdminAeatActionResultDto> {
    const tenantId = await this.invoiceTenant(invoiceId);
    await this.invoices.resendAeat(invoiceId, tenantId, null, { userId: null, reason });
    await this.trace(meta, 'admin.invoice.aeat_resent', tenantId, { invoiceId, reason });
    return { invoiceId, aeatStatus: 'pending', message: 'Reenvío a la AEAT en cola.' };
  }

  private async invoiceTenant(invoiceId: string): Promise<string> {
    const inv = await this.admin.invoice.findUnique({
      where: { id: invoiceId },
      select: { tenantId: true },
    });
    if (!inv) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    return inv.tenantId;
  }

  // ------------------------------------------------------------ sesiones

  async listUserSessions(tenantId: string, userId: string): Promise<AdminUserSessionDto[]> {
    await this.userOrThrow(tenantId, userId);
    const rows = await this.sessions.listActive(tenantId, userId);
    return rows.map((s) => ({
      id: s.id,
      createdAt: s.createdAt.toISOString(),
      lastUsedAt: s.lastUsedAt?.toISOString() ?? null,
      expiresAt: s.expiresAt.toISOString(),
      ipAddress: s.ipAddress ?? null,
      userAgent: s.userAgent ?? null,
      installedApp: s.installedApp,
    }));
  }

  async revokeUserSession(
    tenantId: string,
    userId: string,
    sessionId: string,
    meta: Meta,
  ): Promise<void> {
    await this.userOrThrow(tenantId, userId);
    const session = await this.admin.session.findFirst({
      where: { id: sessionId, tenantId, userId },
      select: { id: true },
    });
    if (!session) {
      throw new NotFoundException({ code: 'session_not_found', message: 'Sesión no encontrada' });
    }
    await this.sessions.revoke({ tenantId, sessionId, reason: 'logout_all' });
    await this.trace(meta, 'admin.user.session_revoked', tenantId, { userId, sessionId });
  }

  private async userOrThrow(tenantId: string, userId: string): Promise<void> {
    // Un tenant anonimizado ya no tiene usuarios con los que hacer nada.
    await this.tenantOrThrow(tenantId);
    const user = await this.admin.user.findFirst({
      where: { id: userId, tenantId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException({ code: 'user_not_found', message: 'Usuario no encontrado' });
    }
  }

  // ------------------------------------------------------ posibles duplicados

  /**
   * Tenants que pueden ser el mismo negocio que uno que se va a dar de alta:
   * mismo NIF, el email del propietario ya es de un usuario o es el email de
   * facturación de otro, o un nombre muy parecido. No bloquea el alta.
   */
  async findDuplicates(q: TenantDuplicatesQuery): Promise<AdminTenantDuplicateDto[]> {
    const found = new Map<string, AdminTenantDuplicateDto>();
    const add = (t: { id: string; name: string; slug: string; status: string }, why: string) => {
      const row = found.get(t.id) ?? { ...t, matches: [] };
      if (!row.matches.includes(why)) row.matches.push(why);
      found.set(t.id, row);
    };
    const select = { id: true, name: true, slug: true, status: true } as const;
    const email = q.email?.trim().toLowerCase();
    if (email) {
      const users = await this.admin.user.findMany({
        where: { email: insensitiveEquals(email), tenant: { deletedAt: null } },
        select: { tenant: { select } },
        take: 10,
      });
      for (const u of users) add(u.tenant, 'El email ya es de un usuario suyo');
      const billing = await this.admin.tenant.findMany({
        where: { deletedAt: null, billingEmail: insensitiveEquals(email) },
        select,
        take: 10,
      });
      for (const t of billing) add(t, 'Es su email de facturación');
    }
    const billingEmail = q.billingEmail?.trim().toLowerCase();
    if (billingEmail && billingEmail !== email) {
      const billing = await this.admin.tenant.findMany({
        where: { deletedAt: null, billingEmail: insensitiveEquals(billingEmail) },
        select,
        take: 10,
      });
      for (const t of billing) add(t, 'Mismo email de facturación');
    }
    const taxId = q.taxId ? normalizeTaxId(q.taxId) : '';
    if (taxId.length >= 5) {
      const same = await this.admin.tenant.findMany({
        where: { deletedAt: null, taxId: insensitiveEquals(taxId) },
        select,
        take: 10,
      });
      for (const t of same) add(t, 'Mismo NIF');
    }
    const name = q.name?.trim();
    if (name && name.length >= 3) {
      const all = await this.admin.tenant.findMany({
        where: { deletedAt: null },
        select: { ...select, billingLegalName: true },
        take: 5000,
      });
      for (const t of all) {
        if (
          isSimilarCompanyName(name, t.name) ||
          (t.billingLegalName ? isSimilarCompanyName(name, t.billingLegalName) : false)
        ) {
          add({ id: t.id, name: t.name, slug: t.slug, status: t.status }, 'Nombre parecido');
        }
      }
    }
    return [...found.values()].slice(0, 10);
  }

  // ------------------------------------------------------ vistas guardadas

  async listViews(superAdminId: string, page: string): Promise<AdminSavedViewDto[]> {
    const rows = await this.admin.superAdminSavedView.findMany({
      where: { superAdminId, page },
      orderBy: { name: 'asc' },
    });
    return rows.map((r) => this.viewDto(r));
  }

  async saveView(
    superAdminId: string,
    input: CreateAdminSavedViewInput,
  ): Promise<AdminSavedViewDto> {
    const count = await this.admin.superAdminSavedView.count({
      where: { superAdminId, page: input.page },
    });
    const existing = await this.admin.superAdminSavedView.findFirst({
      where: { superAdminId, page: input.page, name: input.name },
      select: { id: true },
    });
    if (!existing && count >= 50) {
      throw new ConflictException({
        code: 'too_many_views',
        message: 'Máximo 50 vistas por lista',
      });
    }
    const row = await this.admin.superAdminSavedView.upsert({
      where: {
        superAdminId_page_name: { superAdminId, page: input.page, name: input.name },
      },
      create: {
        superAdminId,
        page: input.page,
        name: input.name,
        filters: input.filters as Prisma.InputJsonValue,
        ...(input.columns ? { columns: input.columns as Prisma.InputJsonValue } : {}),
        ...(input.sort ? { sort: input.sort as Prisma.InputJsonValue } : {}),
      },
      update: {
        filters: input.filters as Prisma.InputJsonValue,
        // Sin columnas ni orden, la vista usa los de siempre.
        columns: input.columns ? (input.columns as Prisma.InputJsonValue) : Prisma.DbNull,
        sort: input.sort ? (input.sort as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
    return this.viewDto(row);
  }

  async deleteView(superAdminId: string, id: string): Promise<void> {
    const res = await this.admin.superAdminSavedView.deleteMany({ where: { id, superAdminId } });
    if (res.count === 0) {
      throw new NotFoundException({ code: 'view_not_found', message: 'Vista no encontrada' });
    }
  }

  private viewDto(r: {
    id: string;
    page: string;
    name: string;
    filters: unknown;
    columns?: unknown;
    sort?: unknown;
    createdAt: Date;
  }): AdminSavedViewDto {
    return {
      id: r.id,
      page: r.page,
      name: r.name,
      filters: (r.filters ?? {}) as Record<string, unknown>,
      columns: Array.isArray(r.columns) ? (r.columns as string[]) : null,
      sort: (r.sort as AdminSavedViewDto['sort']) ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  }
}
