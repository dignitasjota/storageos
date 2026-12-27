import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type TenantEmailDomain } from '@storageos/database';
import {
  type EmailDnsRecordDto,
  type PlatformDomainStatusDto,
  type EmailDomainDto,
  type EmailDomainStatus,
  type UpsertEmailDomainInput,
} from '@storageos/shared';

import { notifyClaimConflict, UNVERIFIED_DOMAIN_HOLD_DAYS } from '../../common/claim-conflict';
import { tenantHasFeature } from '../../common/tenant-features';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { PlatformEmailSettingsService } from '../email/platform-email-settings.service';
import { SenderDomainStatusService } from '../email/sender-domain-status.service';
import { NotificationsService } from '../notifications/notifications.service';

import {
  BrevoDomainsClient,
  BrevoDomainsError,
  isBrevoDomainNotFound,
  type BrevoDomainState,
  type BrevoDomainSummary,
} from './brevo-domains.client';
import {
  DomainOwnershipChecker,
  ownershipHost,
  ownershipValue,
  relativeDnsHost,
} from './domain-ownership.checker';

import type { Env } from '../../config/env.schema';

interface Actor {
  tenantId: string;
  userId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Dominio propio de correo del tenant: alta en la cuenta Brevo de la
 * plataforma, registros DNS que el tenant debe crear y verificación. Mientras
 * no esté verificado (o si el plan deja de incluir `custom_domain`), sus
 * correos salen desde el dominio de la plataforma con su nombre.
 */
@Injectable()
export class EmailDomainsService {
  private readonly logger = new Logger(EmailDomainsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly brevo: BrevoDomainsClient,
    private readonly config: ConfigService<Env, true>,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly ownership: DomainOwnershipChecker,
    private readonly senderDomains: SenderDomainStatusService,
    private readonly platformSettings: PlatformEmailSettingsService,
  ) {}

  async get(tenantId: string): Promise<EmailDomainDto | null> {
    const row = await this.prisma.withTenant(
      (tx) => tx.tenantEmailDomain.findUnique({ where: { tenantId } }),
      tenantId,
    );
    if (!row) return null;
    return this.toDto(row, await this.hasFeature(tenantId));
  }

  async upsert(actor: Actor, input: UpsertEmailDomainInput): Promise<EmailDomainDto> {
    await this.assertFeature(actor.tenantId);
    this.assertAvailable();
    const domain = input.domain.trim().toLowerCase();
    const senders = await this.senderDomainList();
    if (this.isPlatformDomain(domain) || senders.includes(domain)) {
      throw new BadRequestException({
        code: 'domain_not_allowed',
        message: 'Ese dominio es de la plataforma. Usa el dominio de tu negocio.',
      });
    }
    await this.claimDomain(actor, domain);

    const current = await this.admin.tenantEmailDomain.findUnique({
      where: { tenantId: actor.tenantId },
    });
    const fields = {
      fromLocalPart: input.fromLocalPart,
      fromName: input.fromName ? input.fromName : null,
      replyTo: input.replyTo ? input.replyTo : null,
    };

    let row: TenantEmailDomain;
    if (current && current.domain === domain) {
      // Si aún no está verificado, se vuelve a dar de alta en Brevo (o se
      // adopta): borrado allí, se quedaba atascado sin forma de recrearlo.
      const state =
        current.status === 'verified'
          ? null
          : await this.callBrevo(() => this.brevo.create(domain));
      row = await this.admin.tenantEmailDomain.update({
        where: { id: current.id },
        data: {
          ...fields,
          ...(state
            ? {
                status: 'pending',
                dnsRecords: state.records as unknown as Prisma.InputJsonValue,
                lastError: null,
              }
            : {}),
        },
      });
    } else {
      // Dominio nuevo: alta en Brevo (o adopción si ya existía en la cuenta) y
      // código de propiedad nuevo. El dominio anterior NO se borra de Brevo:
      // si fue un error, volver a él no obliga a rehacer los DNS.
      const state = await this.callBrevo(() => this.brevo.create(domain));
      const ownershipToken = randomBytes(16).toString('hex');
      const owned = await this.ownership.check(domain, ownershipToken);
      const verified = state.authenticated && owned;
      const data = {
        domain,
        ...fields,
        status: verified ? 'verified' : 'pending',
        dnsRecords: state.records as unknown as Prisma.InputJsonValue,
        verifiedAt: verified ? new Date() : null,
        ownershipToken,
        ownershipVerifiedAt: owned ? new Date() : null,
        lastCheckedAt: new Date(),
        lastError: null,
      };
      try {
        row = current
          ? await this.admin.tenantEmailDomain.update({ where: { id: current.id }, data })
          : await this.admin.tenantEmailDomain.create({
              data: { tenantId: actor.tenantId, ...data },
            });
      } catch (err) {
        // Dos altas a la vez (otra cuenta con el mismo dominio, o un doble clic).
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw await this.domainTaken(actor.tenantId, domain);
        }
        throw err;
      }
    }

    await this.audit.write({
      tenantId: actor.tenantId,
      userId: actor.userId,
      action: 'tenant.email_domain.updated',
      entityType: 'TenantEmailDomain',
      entityId: row.id,
      changes: { domain, fromLocalPart: fields.fromLocalPart, replyTo: fields.replyTo },
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
    });
    return this.toDto(row, true);
  }

  /**
   * Comprueba que el dominio no lo tiene otra cuenta. Si lo pidió hace más de
   * {@link UNVERIFIED_DOMAIN_HOLD_DAYS} días y nunca ha demostrado que es suyo,
   * se le quita: no puede bloquear para siempre al dueño real.
   */
  private async claimDomain(actor: Actor, domain: string): Promise<void> {
    const taken = await this.admin.tenantEmailDomain.findUnique({ where: { domain } });
    if (!taken || taken.tenantId === actor.tenantId) return;
    if (!(await this.isAbandoned(taken))) throw await this.domainTaken(actor.tenantId, domain);
    const released = await this.admin.tenantEmailDomain.deleteMany({
      where: {
        id: taken.id,
        tenantId: taken.tenantId,
        domain,
        verifiedAt: null,
        ownershipVerifiedAt: null,
      },
    });
    if (released.count === 0) throw await this.domainTaken(actor.tenantId, domain);
    await this.audit.write({
      tenantId: taken.tenantId,
      userId: null,
      action: 'tenant.email_domain.released',
      entityType: 'TenantEmailDomain',
      entityId: taken.id,
      changes: { domain },
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
    });
    await this.notify(taken.tenantId, {
      title: `Se ha quitado el dominio ${domain}`,
      body: `Llevaba más de ${UNVERIFIED_DOMAIN_HOLD_DAYS} días sin verificarse. Si es tuyo, vuelve a añadirlo en Configuración → Correo y publica los registros DNS.`,
    });
  }

  private async isAbandoned(row: TenantEmailDomain): Promise<boolean> {
    if (row.status === 'verified' || row.verifiedAt || row.ownershipVerifiedAt) return false;
    // Cuándo lo pidió por primera vez: volver a guardarlo no reinicia el plazo.
    const first = await this.admin.auditLog.findFirst({
      where: {
        tenantId: row.tenantId,
        action: 'tenant.email_domain.updated',
        changes: { path: ['domain'], equals: row.domain },
      },
      orderBy: { occurredAt: 'asc' },
      select: { occurredAt: true },
    });
    const since = first?.occurredAt ?? row.createdAt;
    if (since.getTime() + UNVERIFIED_DOMAIN_HOLD_DAYS * 24 * 60 * 60 * 1000 > Date.now()) {
      return false;
    }
    // Puede haber publicado el TXT sin volver a pulsar «Verificar».
    return !(await this.ownership.check(row.domain, row.ownershipToken));
  }

  private async domainTaken(tenantId: string, domain: string): Promise<ConflictException> {
    await notifyClaimConflict(this.admin, { tenantId, kind: 'email_domain', value: domain });
    return new ConflictException({
      code: 'domain_taken',
      message: 'Ese dominio no se puede usar. Si es tuyo, escríbenos a soporte.',
    });
  }

  /** Pide a Brevo que compruebe los DNS del tenant. */
  async verify(actor: Actor): Promise<EmailDomainDto> {
    await this.assertFeature(actor.tenantId);
    this.assertAvailable();
    const row = await this.admin.tenantEmailDomain.findUnique({
      where: { tenantId: actor.tenantId },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'email_domain_not_found',
        message: 'Primero indica tu dominio.',
      });
    }
    const state = await this.callBrevo(() => this.brevo.authenticate(row.domain));
    const updated = await this.applyState(row, state);
    if (updated.status === 'verified' && row.status !== 'verified') {
      await this.audit.write({
        tenantId: actor.tenantId,
        userId: actor.userId,
        action: 'tenant.email_domain.verified',
        entityType: 'TenantEmailDomain',
        entityId: row.id,
        changes: { domain: row.domain },
        ipAddress: actor.ipAddress ?? null,
        userAgent: actor.userAgent ?? null,
      });
    }
    return this.toDto(updated, true);
  }

  async remove(actor: Actor): Promise<void> {
    const row = await this.admin.tenantEmailDomain.findUnique({
      where: { tenantId: actor.tenantId },
    });
    if (!row) return;
    // Solo se quita de la app: en Brevo se conserva (si fue un error, volver a
    // añadirlo no obliga a rehacer los DNS). La limpieza en Brevo es manual.
    await this.admin.tenantEmailDomain.delete({ where: { id: row.id } });
    await this.audit.write({
      tenantId: actor.tenantId,
      userId: actor.userId,
      action: 'tenant.email_domain.removed',
      entityType: 'TenantEmailDomain',
      entityId: row.id,
      changes: { domain: row.domain },
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
    });
  }

  /**
   * ¿Están autenticados los dominios de los remitentes de la plataforma en
   * Brevo y en Resend? Si no lo está, el proveedor acepta el envío y lo rechaza después
   * (la app no se entera): se avisa en el panel admin.
   */
  async platformDomainStatus(domains?: string[]): Promise<PlatformDomainStatusDto[]> {
    const list = domains?.length
      ? domains
      : [this.config.get('EMAIL_FROM_ADDRESS', { infer: true }).split('@')[1] ?? ''];
    const unique = [...new Set(list.map((d) => d.toLowerCase()).filter(Boolean))];
    return Promise.all(
      unique.map(async (domain) => ({ domain, ...(await this.senderDomains.check(domain)) })),
    );
  }

  /** Créditos de la cuenta Brevo de la plataforma (null sin clave o si falla). */
  async brevoAccount(): Promise<{ credits: number | null; plan: string | null } | null> {
    if (!this.brevo.available) return null;
    try {
      return await this.brevo.account();
    } catch (err) {
      this.logger.warn(`Brevo: cuenta: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * Dominios de la cuenta Brevo de la plataforma que ya no usa ningún tenant
   * (quitados, cambiados por otro o creados a mano). La app nunca los borra
   * sola; el super admin los revisa y limpia desde su panel. Se excluyen los
   * de la plataforma, también los de sus remitentes.
   */
  async listUnusedBrevoDomains(): Promise<BrevoDomainSummary[]> {
    this.assertAvailable();
    const [inBrevo, inUse, senders] = await Promise.all([
      this.callBrevo(() => this.brevo.list()),
      this.admin.tenantEmailDomain.findMany({ select: { domain: true } }),
      this.senderDomainList(),
    ]);
    const used = new Set(inUse.map((d) => d.domain));
    return inBrevo
      .filter((d) => !used.has(d.domain) && !this.isProtectedDomain(d.domain, senders))
      .sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /** Borra de Brevo un dominio sin uso. Nunca uno asignado a un tenant. */
  async deleteUnusedBrevoDomain(domain: string): Promise<void> {
    this.assertAvailable();
    const normalized = domain.trim().toLowerCase();
    if (this.isProtectedDomain(normalized, await this.senderDomainList())) {
      throw new BadRequestException({
        code: 'domain_not_allowed',
        message: 'Es un dominio de la plataforma (lo usa algún remitente).',
      });
    }
    const inUse = await this.admin.tenantEmailDomain.findUnique({ where: { domain: normalized } });
    if (inUse) {
      throw new ConflictException({
        code: 'email_domain_in_use',
        message: 'Ese dominio lo está usando un tenant.',
      });
    }
    await this.callBrevo(() => this.brevo.deleteDomain(normalized));
  }

  /**
   * Revisión diaria (cron): los pendientes y los que fallaron se verifican
   * solos cuando el tenant pone (o arregla) los DNS; si un dominio verificado
   * deja de estarlo, sus correos vuelven a salir desde la plataforma y se avisa
   * al tenant.
   */
  async recheckAll(): Promise<{ checked: number; verified: number; failed: number }> {
    if (!this.brevo.available) return { checked: 0, verified: 0, failed: 0 };
    const rows = await this.admin.tenantEmailDomain.findMany({
      where: { status: { in: ['pending', 'failed', 'verified'] } },
      orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } },
      take: 200,
    });
    let verified = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const state =
          row.status === 'verified'
            ? await this.brevo.get(row.domain)
            : await this.brevo.authenticate(row.domain);
        const updated = await this.applyState(row, state);
        if (row.status !== 'verified' && updated.status === 'verified') {
          verified++;
          // Sin «Dominio propio» (bajó de plan) el dominio queda verificado pero
          // sus correos siguen saliendo desde la plataforma: no se le promete.
          const active = await this.hasFeature(row.tenantId);
          await this.notify(row.tenantId, {
            title: `Correo desde ${row.domain} verificado`,
            body: active
              ? `Tus correos a inquilinos ya salen desde ${row.fromLocalPart}@${row.domain}.`
              : `El dominio está verificado, pero para enviar desde ${row.fromLocalPart}@${row.domain} necesitas «Dominio propio» en tu plan.`,
          });
        } else if (row.status === 'verified' && updated.status === 'failed') {
          failed++;
          await this.notify(row.tenantId, {
            title: `Revisa los DNS de ${row.domain}`,
            body: 'Los registros de correo ya no son válidos: mientras tanto tus correos salen desde la plataforma.',
          });
        }
      } catch (err) {
        // Borrado en Brevo (a mano): deja de estar verificado, o sus correos
        // seguirían saliendo con un remitente que Brevo rechaza.
        const gone = err instanceof BrevoDomainsError && isBrevoDomainNotFound(err);
        await this.admin.tenantEmailDomain.update({
          where: { id: row.id },
          data: {
            lastCheckedAt: new Date(),
            ...(gone
              ? {
                  status: 'failed',
                  verifiedAt: null,
                  lastError: 'El dominio ya no está dado de alta. Vuelve a guardarlo.',
                }
              : { lastError: err instanceof Error ? err.message.slice(0, 500) : String(err) }),
          },
        });
        if (gone && row.status === 'verified') {
          failed++;
          await this.notify(row.tenantId, {
            title: `Vuelve a guardar ${row.domain}`,
            body: 'El dominio ya no está dado de alta para enviar correo: mientras tanto tus correos salen desde la plataforma. Guárdalo otra vez en Configuración → Correo.',
          });
        }
      }
    }
    return { checked: rows.length, verified, failed };
  }

  /**
   * Verificado = Brevo autentica el dominio **y** el tenant ha probado que es
   * suyo (TXT de propiedad). La propiedad, una vez probada, no se vuelve a
   * exigir mientras no cambie el dominio.
   */
  private async applyState(
    row: TenantEmailDomain,
    state: BrevoDomainState,
  ): Promise<TenantEmailDomain> {
    const owned =
      row.ownershipVerifiedAt !== null ||
      (await this.ownership.check(row.domain, row.ownershipToken));
    const status: EmailDomainStatus =
      state.authenticated && owned
        ? 'verified'
        : row.status === 'verified' || row.status === 'failed'
          ? 'failed'
          : 'pending';
    return this.admin.tenantEmailDomain.update({
      where: { id: row.id },
      data: {
        status,
        dnsRecords: state.records as unknown as Prisma.InputJsonValue,
        ownershipVerifiedAt: owned ? (row.ownershipVerifiedAt ?? new Date()) : null,
        verifiedAt: status === 'verified' ? (row.verifiedAt ?? new Date()) : null,
        lastCheckedAt: new Date(),
        lastError: null,
      },
    });
  }

  private async notify(tenantId: string, n: { title: string; body: string }): Promise<void> {
    await this.notifications
      .create(tenantId, {
        type: 'email_domain.status',
        title: n.title,
        body: n.body,
        link: '/settings/email',
      })
      .catch(() => undefined);
  }

  private async callBrevo<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof BrevoDomainsError && err.status === 0) {
        throw new ServiceUnavailableException({
          code: 'email_domain_provider_unavailable',
          message: 'El proveedor de correo no responde. Inténtalo de nuevo en unos minutos.',
        });
      }
      if (err instanceof BrevoDomainsError) {
        throw new BadRequestException({
          code: 'email_domain_provider_error',
          message: `El proveedor de correo rechazó el dominio: ${err.message}`,
        });
      }
      throw err;
    }
  }

  private assertAvailable(): void {
    if (!this.brevo.available) {
      throw new ServiceUnavailableException({
        code: 'email_domains_not_available',
        message: 'El envío desde dominio propio no está disponible todavía.',
      });
    }
  }

  private async assertFeature(tenantId: string): Promise<void> {
    if (!(await this.hasFeature(tenantId))) {
      throw new ForbiddenException({
        code: 'feature_not_in_plan',
        message: 'El correo desde tu dominio forma parte de «Dominio propio».',
        details: { requiredFeature: 'custom_domain' },
      });
    }
  }

  async hasFeature(tenantId: string): Promise<boolean> {
    return tenantHasFeature(this.admin, tenantId, 'custom_domain');
  }

  /** El dominio (o un subdominio) de la plataforma no se puede usar. */
  private isPlatformDomain(domain: string): boolean {
    const platform: string[] = [];
    const from = this.config.get('EMAIL_FROM_ADDRESS', { infer: true });
    const fromDomain = from.split('@')[1];
    if (fromDomain) platform.push(fromDomain.toLowerCase());
    try {
      platform.push(new URL(this.config.get('WEB_BASE_URL', { infer: true })).hostname);
    } catch {
      // sin WEB_BASE_URL válida
    }
    return platform.some((p) => p !== 'localhost' && (domain === p || domain.endsWith(`.${p}`)));
  }

  /** Dominios de los remitentes puestos en el panel (Correo saliente). */
  private async senderDomainList(): Promise<string[]> {
    const { effective } = await this.platformSettings.getSenders();
    return [
      ...new Set(
        Object.values(effective)
          .map((s) => s.email.split('@')[1]?.toLowerCase() ?? '')
          .filter(Boolean),
      ),
    ];
  }

  /** No se borra de Brevo: el de la plataforma, el de un remitente o su dominio raíz. */
  private isProtectedDomain(domain: string, senders: string[]): boolean {
    return (
      this.isPlatformDomain(domain) ||
      senders.some((p) => domain === p || domain.endsWith(`.${p}`) || p.endsWith(`.${domain}`))
    );
  }

  private toDto(row: TenantEmailDomain, active: boolean): EmailDomainDto {
    return {
      domain: row.domain,
      fromAddress: `${row.fromLocalPart}@${row.domain}`,
      fromName: row.fromName,
      replyTo: row.replyTo,
      status: row.status as EmailDomainStatus,
      records: [
        {
          label: 'Verificación de propiedad (TrasterOS)',
          type: 'TXT',
          host: relativeDnsHost(ownershipHost(row.domain), row.domain),
          value: ownershipValue(row.ownershipToken),
          ok: row.ownershipVerifiedAt !== null,
        },
        ...((row.dnsRecords as unknown as EmailDnsRecordDto[]) ?? []).map((r) => ({
          ...r,
          host: relativeDnsHost(r.host, row.domain),
        })),
      ],
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      lastError: row.lastError,
      active,
    };
  }
}
