import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EmailAddressSchema,
  PLATFORM_EMAIL_KIND_NONE,
  PLATFORM_EMAIL_KINDS,
  PLATFORM_EMAIL_LOG_STATUSES,
  platformUnsubscribeHeaders,
  platformUnsubscribeLinkIn,
  ResendPlatformEmailSchema,
} from '@storageos/shared';

import { Public } from '../../common/decorators/public.decorator';
import { platformNewsOptOutOf } from '../../common/marketing/platform-news-opt-out';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { PlatformEmailLogService } from '../email/platform-email-log.service';

import { AdminAudit, AdminAuditRead } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Env } from '../../config/env.schema';
import type {
  PlatformEmailBodyDto,
  PlatformEmailLogPageDto,
  PlatformEmailProblemDto,
  PlatformEmailStatsDto,
} from '@storageos/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// «complained» (Marcó spam) no es un estado de entrega: filtra por la marca de la queja.
const STATUSES: readonly string[] = [...PLATFORM_EMAIL_LOG_STATUSES, 'complained'];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Las alertas al administrador (MRR, impagos, resumen semanal) solo las ve el
 * superadmin: el rol soporte no las tiene en la lista, el cuerpo ni el CSV (y
 * el reenvío ya es solo del superadmin).
 */
function hidesAdminAlerts(viewer: AuthenticatedSuperAdmin): boolean {
  return viewer.role !== 'superadmin';
}

/** Historial de los correos que manda la plataforma (lectura: también soporte). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/email-log')
export class AdminEmailLogController {
  constructor(
    private readonly log: PlatformEmailLogService,
    private readonly email: EmailService,
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Get('stats')
  stats(@Query('weeks') weeks?: string): Promise<PlatformEmailStatsDto> {
    return this.log.stats(Number(weeks) || 8);
  }

  @Get('problems')
  problems(): Promise<PlatformEmailProblemDto[]> {
    return this.log.problems();
  }

  @AdminAuditRead('admin.email_log.exported')
  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="correos-enviados.csv"')
  exportCsv(
    @CurrentSuperAdmin() viewer: AuthenticatedSuperAdmin,
    @Query('search') search?: string,
    @Query('tenantId') tenantId?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
    @Query('announcementId') announcementId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('recipient') recipient?: string,
  ): Promise<string> {
    return this.log.exportCsv({
      ...this.filters({ search, tenantId, kind, status, announcementId, from, to, recipient }),
      hideAdminAlerts: hidesAdminAlerts(viewer),
    });
  }

  @Get()
  list(
    @CurrentSuperAdmin() viewer: AuthenticatedSuperAdmin,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('tenantId') tenantId?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
    @Query('announcementId') announcementId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('recipient') recipient?: string,
  ): Promise<PlatformEmailLogPageDto> {
    return this.log.list({
      ...this.filters({
        cursor,
        search,
        tenantId,
        kind,
        status,
        announcementId,
        from,
        to,
        recipient,
      }),
      ...(limit ? { limit: Number(limit) || 50 } : {}),
      hideAdminAlerts: hidesAdminAlerts(viewer),
    });
  }

  @AdminAuditRead('admin.email_log.body_viewed', undefined, { once: true })
  @Get(':id/body')
  body(
    @CurrentSuperAdmin() viewer: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PlatformEmailBodyDto> {
    return this.log.body(id, { hideAdminAlerts: hidesAdminAlerts(viewer) });
  }

  /**
   * Vuelve a enviar el mismo correo, a la misma dirección o a otra (p. ej. la
   * corregida de una errata), con su remitente, su dirección de respuesta y
   * sus cabeceras (queda como uno nuevo, enlazado al original y sin contar en
   * las cifras del anuncio). Un doble clic manda uno solo.
   */
  @Post(':id/resend')
  @RequireSuperadmin()
  @AdminAudit('admin.email_log.resent', 'platform_email', { values: true, result: true })
  @HttpCode(HttpStatus.OK)
  async resend(
    @Param('id', new ParseUUIDPipe()) id: string,
    // El cuerpo es opcional (sin él, a la misma dirección): se valida a mano.
    @Body() rawBody: unknown,
  ): Promise<{ suppressed: string | null; recipient: string; resentId: string | null }> {
    const parsed = ResendPlatformEmailSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_email', message: 'Dirección no válida' });
    }
    const mail = await this.log.forResend(id);
    const to = parsed.data.to ?? mail.recipient;
    const redirected = to !== mail.recipient;
    // Un comercial (lleva su enlace de baja: anuncio comercial, oferta,
    // retención, resumen de novedades) no se reenvía a quien se dio de baja de
    // las novedades y ofertas después, y sale con la baja de un clic.
    const unsubscribe = platformUnsubscribeLinkIn(mail.html);
    const announcement = mail.announcementId
      ? await this.admin.platformAnnouncement.findUnique({
          where: { id: mail.announcementId },
          select: { commercial: true },
        })
      : null;
    const commercial =
      !!unsubscribe || mail.kind === 'product_updates_digest' || !!announcement?.commercial;
    // Su enlace de baja es el del destinatario original: a otra dirección daría
    // de baja a quien no es (y lo comercial no se manda a quien no lo pidió).
    if (commercial && redirected) {
      throw new BadRequestException({
        code: 'commercial_not_redirectable',
        message:
          'Un correo comercial lleva el enlace de baja de su destinatario: no se reenvía a otra dirección.',
      });
    }
    if (commercial && (await platformNewsOptOutOf(this.admin, to))) {
      throw new ConflictException({
        code: 'recipient_opted_out',
        message:
          'No se reenvía: esta dirección se dio de baja de las novedades y ofertas de TrasterOS.',
      });
    }
    if (!(await this.log.claimResend(id))) {
      throw new ConflictException({
        code: 'email_resend_in_progress',
        message: 'Este correo se acaba de reenviar. Espera unos segundos antes de repetirlo.',
      });
    }
    // Las cabeceras guardadas con el correo; los guardados antes de guardarlas
    // rehacen la baja de un clic a partir del enlace del HTML.
    const headers =
      mail.headers ??
      (unsubscribe
        ? platformUnsubscribeHeaders(unsubscribe, this.config.get('API_BASE_URL', { infer: true }))
        : null);
    const result = await this.email.sendRendered({
      to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      ...(headers ? { headers } : {}),
      ...(mail.kind ? { kind: mail.kind } : mail.category ? { category: mail.category } : {}),
      ...(mail.fromName ? { fromName: mail.fromName } : {}),
      ...(mail.replyTo ? { replyTo: { email: mail.replyTo } } : {}),
      aboutTenantId: mail.tenantId,
      ...(mail.customerId ? { aboutCustomerId: mail.customerId } : {}),
      ...(mail.leadId ? { aboutLeadId: mail.leadId } : {}),
      resendOfId: id,
    });
    return {
      suppressed: result.suppressed ?? null,
      recipient: to,
      resentId: result.logId ?? null,
    };
  }

  private filters(q: {
    cursor?: string | undefined;
    search?: string | undefined;
    tenantId?: string | undefined;
    kind?: string | undefined;
    status?: string | undefined;
    announcementId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    recipient?: string | undefined;
  }) {
    const { cursor, search, tenantId, kind, status, announcementId, from, to, recipient } = q;
    if (recipient !== undefined && !EmailAddressSchema.safeParse({ email: recipient }).success) {
      throw new BadRequestException({ code: 'invalid_email', message: 'Dirección no válida' });
    }
    for (const [key, value] of [
      ['cursor', cursor],
      ['tenantId', tenantId],
      ['announcementId', announcementId],
    ] as const) {
      if (value && !UUID_RE.test(value)) {
        throw new BadRequestException({ code: 'invalid_id', message: `${key} no es un UUID` });
      }
    }
    if (status && !STATUSES.includes(status)) {
      throw new BadRequestException({ code: 'invalid_status', message: 'Estado no válido' });
    }
    if (
      kind &&
      kind !== PLATFORM_EMAIL_KIND_NONE &&
      !(PLATFORM_EMAIL_KINDS as readonly string[]).includes(kind)
    ) {
      throw new BadRequestException({ code: 'invalid_kind', message: 'Tipo de correo no válido' });
    }
    for (const day of [from, to]) {
      if (day && (!DAY_RE.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)))) {
        throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida' });
      }
    }
    if (from && to && from > to) {
      throw new BadRequestException({
        code: 'invalid_date_range',
        message: '«Desde» no puede ser posterior a «Hasta»',
      });
    }
    return {
      ...(cursor ? { cursor } : {}),
      ...(search ? { search } : {}),
      ...(tenantId ? { tenantId } : {}),
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(announcementId ? { announcementId } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(recipient ? { recipient: recipient.trim().toLowerCase() } : {}),
    };
  }
}
