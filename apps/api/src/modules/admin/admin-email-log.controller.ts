import {
  BadRequestException,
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
import {
  PLATFORM_EMAIL_KIND_NONE,
  PLATFORM_EMAIL_KINDS,
  PLATFORM_EMAIL_LOG_STATUSES,
} from '@storageos/shared';

import { Public } from '../../common/decorators/public.decorator';
import { EmailService } from '../email/email.service';
import { PlatformEmailLogService } from '../email/platform-email-log.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type {
  PlatformEmailBodyDto,
  PlatformEmailLogPageDto,
  PlatformEmailProblemDto,
  PlatformEmailStatsDto,
} from '@storageos/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly string[] = PLATFORM_EMAIL_LOG_STATUSES;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Historial de los correos que manda la plataforma (lectura: también soporte). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/email-log')
export class AdminEmailLogController {
  constructor(
    private readonly log: PlatformEmailLogService,
    private readonly email: EmailService,
  ) {}

  @Get('stats')
  stats(@Query('weeks') weeks?: string): Promise<PlatformEmailStatsDto> {
    return this.log.stats(Number(weeks) || 8);
  }

  @Get('problems')
  problems(): Promise<PlatformEmailProblemDto[]> {
    return this.log.problems();
  }

  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="correos-enviados.csv"')
  exportCsv(
    @Query('search') search?: string,
    @Query('tenantId') tenantId?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
    @Query('announcementId') announcementId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<string> {
    return this.log.exportCsv(
      this.filters({ search, tenantId, kind, status, announcementId, from, to }),
    );
  }

  @Get()
  list(
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('tenantId') tenantId?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
    @Query('announcementId') announcementId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<PlatformEmailLogPageDto> {
    return this.log.list({
      ...this.filters({ cursor, search, tenantId, kind, status, announcementId, from, to }),
      ...(limit ? { limit: Number(limit) || 50 } : {}),
    });
  }

  @Get(':id/body')
  body(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformEmailBodyDto> {
    return this.log.body(id);
  }

  /**
   * Vuelve a enviar el mismo correo a la misma dirección, con su remitente,
   * su dirección de respuesta y sus cabeceras (queda como uno nuevo, enlazado
   * al original y sin contar en las cifras del anuncio). Un doble clic manda
   * uno solo.
   */
  @Post(':id/resend')
  @RequireSuperadmin()
  @AdminAudit('admin.email_log.resent', 'platform_email', { result: true })
  @HttpCode(HttpStatus.OK)
  async resend(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ suppressed: string | null; recipient: string; resentId: string | null }> {
    const mail = await this.log.forResend(id);
    if (!(await this.log.claimResend(id))) {
      throw new ConflictException({
        code: 'email_resend_in_progress',
        message: 'Este correo se acaba de reenviar. Espera unos segundos antes de repetirlo.',
      });
    }
    const headers = mail.headers;
    const result = await this.email.sendRendered({
      to: mail.recipient,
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
      recipient: mail.recipient,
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
  }) {
    const { cursor, search, tenantId, kind, status, announcementId, from, to } = q;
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
    };
  }
}
