import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  type EmailUsageDto,
  type EmailSuppressionDto,
  emailProviderLabel,
  isValidCustomDomain,
  PLATFORM_SENDER_CATEGORIES,
  renderAdminEmail,
  type PlatformDomainStatusDto,
  type PlatformSendersDto,
  type PlatformEmailSettingsDto,
  SendTestEmailSchema,
  type TestEmailResultDto,
  type TestEmailStatusDto,
  type UnusedBrevoDomainDto,
  UpdatePlatformEmailSettingsSchema,
  UpdatePlatformSendersSchema,
  type UnblockEmailAddressResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { TtlCache } from '../../common/cache/ttl-cache';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailSuppressionsService } from '../email/email-suppressions.service';
import { EmailService } from '../email/email.service';
import { PlatformEmailSettingsService } from '../email/platform-email-settings.service';
import { SenderDomainStatusService, isDomainUnusable } from '../email/sender-domain-status.service';
import { EmailDomainsService } from '../email-domains/email-domains.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminEmailHealthService } from './admin-email-health.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SuperAdminAuditService } from './super-admin-audit.service';

import type { Request } from 'express';

class UpdatePlatformEmailSettingsDto extends createZodDto(UpdatePlatformEmailSettingsSchema) {}
class SendTestEmailDto extends createZodDto(SendTestEmailSchema) {}
class UpdatePlatformSendersDto extends createZodDto(UpdatePlatformSendersSchema) {}

/**
 * Correo saliente de la plataforma: qué proveedor (Brevo / Resend) envía y si se
 * reintenta con el otro al fallar. Leer: cualquier super admin; cambiar o
 * mandar una prueba: rol superadmin.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/email-settings')
export class AdminEmailSettingsController {
  /** Brevo y Resend tardan: el estado de los dominios se guarda 5 minutos. */
  private readonly providerCache = new TtlCache<unknown>(
    process.env.NODE_ENV === 'test' ? 0 : 5 * 60_000,
  );

  constructor(
    private readonly settings: PlatformEmailSettingsService,
    private readonly mail: EmailService,
    private readonly audit: SuperAdminAuditService,
    private readonly emailDomains: EmailDomainsService,
    private readonly suppressions: EmailSuppressionsService,
    private readonly admin: PrismaAdminService,
    private readonly emailHealth: AdminEmailHealthService,
    private readonly senderDomains: SenderDomainStatusService,
  ) {}

  /**
   * Correos de las últimas 24 horas por proveedor (plataforma e inquilinos),
   * cuántos salieron por el respaldo y los créditos que le quedan a Brevo.
   */
  @Get('usage')
  async usage(@Query('refresh') refresh?: string): Promise<EmailUsageDto> {
    const since = new Date(Date.now() - 24 * 3_600_000);
    const [platform, tenants, platformFallback, tenantFallback, order, account] = await Promise.all(
      [
        this.admin.platformEmailLog.groupBy({
          by: ['provider', 'status'],
          where: { createdAt: { gte: since } },
          _count: { _all: true },
        }),
        this.admin.communication.groupBy({
          by: ['provider', 'status'],
          where: { channel: 'email', createdAt: { gte: since }, provider: { not: null } },
          _count: { _all: true },
        }),
        this.admin.platformEmailLog.count({
          where: { createdAt: { gte: since }, viaFallback: true },
        }),
        this.admin.communication.count({
          where: { channel: 'email', createdAt: { gte: since }, viaFallback: true },
        }),
        this.settings.sendOrder(),
        (async () => {
          if (refresh === '1') this.providerCache.clear();
          return this.providerCache.get('brevo-account', () =>
            this.emailDomains.brevoAccount(),
          ) as Promise<{ credits: number | null; plan: string | null } | null>;
        })(),
      ],
    );
    const primary = order[0] ?? 'smtp';
    const by = new Map<string, { sent: number; failed: number; bounced: number }>();
    for (const row of [...platform, ...tenants]) {
      const provider = row.provider || 'desconocido';
      const cur = by.get(provider) ?? { sent: 0, failed: 0, bounced: 0 };
      const n = row._count._all;
      if (row.status === 'failed') cur.failed += n;
      else if (row.status === 'bounced') cur.bounced += n;
      else if (row.status === 'sent' || row.status === 'delivered') cur.sent += n;
      else continue;
      by.set(provider, cur);
    }
    const providers = [...by.entries()]
      .map(([provider, c]) => ({ provider, ...c }))
      .sort((a, b) => b.sent - a.sent);
    return {
      primary,
      providers,
      viaFallback: platformFallback + tenantFallback,
      brevoCreditsLeft: account?.credits ?? null,
      brevoPlan: account?.plan ?? null,
      brevoAccountError: this.settings.isConfigured('brevo') && account === null,
    };
  }

  /** ¿Están autenticados en cada proveedor los dominios de los remitentes de la plataforma? */
  @Get('platform-domain')
  async platformDomain(@Query('refresh') refresh?: string): Promise<PlatformDomainStatusDto[]> {
    if (refresh === '1') {
      this.providerCache.clear();
      this.senderDomains.clear();
    }
    const senders = await this.settings.getSenders();
    const domains = Object.values(senders.effective).map((s) => s.email.split('@')[1] ?? '');
    return this.providerCache.get(`domains:${[...new Set(domains)].sort().join(',')}`, () =>
      this.emailDomains.platformDomainStatus(domains),
    ) as Promise<PlatformDomainStatusDto[]>;
  }

  /** Remitentes de los correos de la plataforma (común y por tipo de correo). */
  @Get('senders')
  senders(): Promise<PlatformSendersDto> {
    return this.settings.getSenders();
  }

  @RequireSuperadmin()
  @Put('senders')
  async updateSenders(
    @Body() body: UpdatePlatformSendersDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<PlatformSendersDto> {
    if (!body.confirmUnauthenticated) await this.assertSenderDomains(body);
    const before = await this.settings.getSenders();
    const result = await this.settings.updateSenders(body);
    this.providerCache.clear();
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.email_senders.updated',
      targetType: 'platform_email_settings',
      changes: {
        senders: body,
        previous: { default: before.default, categories: before.categories },
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }

  /**
   * Una dirección nueva de un dominio sin autenticar se acepta al enviar y se
   * rechaza después: se pide confirmación (409 `sender_domain_unauthenticated`).
   * Solo se miran las direcciones que cambian.
   */
  private async assertSenderDomains(body: UpdatePlatformSendersDto): Promise<void> {
    const current = await this.settings.getSenders();
    const before = new Set(
      [current.default, ...Object.values(current.categories)].map((s) => s.email).filter(Boolean),
    );
    const added = [body.default, ...PLATFORM_SENDER_CATEGORIES.map((c) => body[c])].flatMap((s) =>
      s?.email && !before.has(s.email) ? [s.email.split('@')[1]!] : [],
    );
    const unusable: string[] = [];
    for (const domain of new Set(added)) {
      if (isDomainUnusable(await this.senderDomains.check(domain))) unusable.push(domain);
    }
    if (unusable.length === 0) return;
    throw new ConflictException({
      code: 'sender_domain_unauthenticated',
      message: `El dominio ${unusable.join(', ')} no está autenticado en tu proveedor de correo: los correos con esa dirección no llegarán.`,
      details: { domains: unusable },
    });
  }

  /** Lista de supresión: direcciones que rebotan o marcaron spam. */
  @Get('suppressions')
  suppressionList(
    @Query('search') search?: string,
    @Query('cursor') cursor?: string,
  ): Promise<{ items: EmailSuppressionDto[]; nextCursor: string | null }> {
    // Un cursor que no es un UUID daba 500.
    if (cursor && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor)) {
      throw new BadRequestException({ code: 'invalid_id', message: 'cursor no es un UUID' });
    }
    return this.suppressions.list({
      ...(search ? { search } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  /**
   * Quita una dirección de la lista (p. ej. el buzón vuelve a funcionar). Un
   * bloqueo total se quita también en Brevo, que bloquea la dirección por su
   * cuenta (si no, seguiría rechazando sus correos sin avisar).
   */
  @RequireSuperadmin()
  @Delete('suppressions/:id')
  @HttpCode(HttpStatus.OK)
  async removeSuppression(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<UnblockEmailAddressResultDto> {
    const removed = await this.suppressions.remove(id);
    if (!removed) {
      throw new NotFoundException({ code: 'suppression_not_found', message: 'No encontrada' });
    }
    // Los bloqueos comerciales de un tenant (queja a una campaña) son solo nuestros.
    const brevo =
      removed.tenantId === null && removed.scope === 'all'
        ? await this.emailHealth.unblockInBrevo(removed.email)
        : 'not_blocked';
    // Con la dirección y el motivo: después hay que saber qué se desbloqueó.
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.email_suppression.removed',
      targetType: 'email_suppression',
      changes: { id, email: removed.email, scope: removed.scope, reason: removed.reason, brevo },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return { email: removed.email, removed: 1, brevo };
  }

  /**
   * Dominios de la cuenta Brevo que ya no usa ningún tenant (la app nunca los
   * borra sola). 503 `email_domains_not_available` sin `BREVO_API_KEY`.
   */
  @Get('brevo-domains/unused')
  unusedBrevoDomains(@Query('refresh') refresh?: string): Promise<UnusedBrevoDomainDto[]> {
    if (refresh === '1') this.providerCache.clear();
    return this.providerCache.get('brevo-unused', () =>
      this.emailDomains.listUnusedBrevoDomains(),
    ) as Promise<UnusedBrevoDomainDto[]>;
  }

  @RequireSuperadmin()
  @Delete('brevo-domains/:domain')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteBrevoDomain(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('domain') domain: string,
    @Req() req: Request,
  ): Promise<void> {
    if (!isValidCustomDomain(domain)) {
      throw new BadRequestException({ code: 'invalid_domain', message: 'Dominio no válido.' });
    }
    await this.emailDomains.deleteUnusedBrevoDomain(domain);
    this.providerCache.clear();
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.brevo_domain.deleted',
      targetType: 'brevo_domain',
      changes: { domain: domain.toLowerCase() },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  @Get()
  get(): Promise<PlatformEmailSettingsDto> {
    return this.settings.get();
  }

  @RequireSuperadmin()
  @Put()
  @HttpCode(HttpStatus.OK)
  async update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdatePlatformEmailSettingsDto,
    @Req() req: Request,
  ): Promise<PlatformEmailSettingsDto> {
    const before = await this.settings.get();
    const result = await this.settings.update(body);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.email_settings.updated',
      targetType: 'platform_email_settings',
      changes: {
        provider: body.provider,
        fallbackEnabled: body.fallbackEnabled,
        previous: { provider: before.provider, fallbackEnabled: before.fallbackEnabled },
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }

  @AdminAudit('admin.email_settings.test_sent')
  @RequireSuperadmin()
  @Post('test')
  @HttpCode(HttpStatus.OK)
  async test(@Body() body: SendTestEmailDto): Promise<TestEmailResultDto> {
    if (body.provider && !this.settings.isConfigured(body.provider)) {
      throw new BadRequestException({
        code: 'email_provider_not_configured',
        message: `No hay clave de ${emailProviderLabel(body.provider)}: no se puede probar.`,
      });
    }
    // Sin elegir, el remitente de los correos de cuenta: son los que no pueden fallar.
    const from = (
      body.sender
        ? await this.settings.platformSender(body.sender === 'default' ? undefined : body.sender)
        : await this.settings.platformSender(undefined, 'verify_email')
    ).from.email;
    const sentAt = new Date().toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });
    const { html, text } = renderAdminEmail(
      `Este es un correo de prueba enviado desde el panel de administración (${sentAt}).`,
    );
    let res;
    try {
      // Por el servicio común: queda en «Correos enviados» con la marca de TrasterOS.
      res = await this.mail.sendRendered({
        to: body.to,
        kind: 'admin_alert',
        ...(body.sender ? { senderCategory: body.sender } : { senderKind: 'verify_email' }),
        ...(body.provider ? { forceProvider: body.provider } : {}),
        // Una prueba dice la verdad sobre su proveedor: no salta a otro después.
        noAutoRetry: true,
        aboutTenantId: null,
        subject: 'Prueba de correo de TrasterOS',
        html,
        text,
      });
    } catch (err) {
      // El mensaje del proveedor (sin claves) ayuda a diagnosticar: dominio no
      // autenticado, cupo agotado, clave inválida…
      throw new BadGatewayException({
        code: 'email_send_failed',
        message: `No se pudo enviar: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (res.suppressed) {
      throw new BadGatewayException({ code: 'email_suppressed', message: res.suppressed });
    }
    return {
      provider: res.provider ?? 'unknown',
      providerMessageId: res.providerMessageId,
      viaFallback: res.viaFallback ?? false,
      from,
      logId: res.logId ?? null,
    };
  }

  /** Entrega de un correo de prueba (el panel lo consulta hasta ver «Entregado»). */
  @RequireSuperadmin()
  @Get('test/:id')
  async testStatus(@Param('id', new ParseUUIDPipe()) id: string): Promise<TestEmailStatusDto> {
    const row = await this.admin.platformEmailLog.findFirst({
      where: { id, kind: 'admin_alert', tenantId: null },
      select: { status: true, provider: true, errorMessage: true, deliveredAt: true },
    });
    if (!row) {
      throw new NotFoundException({ code: 'email_not_found', message: 'Correo no encontrado' });
    }
    const settings = await this.settings.get();
    const hooks = settings.deliveryWebhooks;
    return {
      status: row.status as TestEmailStatusDto['status'],
      provider: row.provider,
      error: row.errorMessage,
      deliveredAt: row.deliveredAt?.toISOString() ?? null,
      deliveryEventsConfigured:
        row.provider === 'brevo'
          ? hooks.brevo.configured
          : row.provider === 'resend'
            ? hooks.resend.configured
            : false,
    };
  }
}
