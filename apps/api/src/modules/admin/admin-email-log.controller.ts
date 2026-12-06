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
import { ConfigService } from '@nestjs/config';
import {
  PLATFORM_EMAIL_KINDS,
  platformUnsubscribeHeaders,
  platformUnsubscribeLinkIn,
} from '@storageos/shared';

import { Public } from '../../common/decorators/public.decorator';
import { platformNewsOptOutOf } from '../../common/marketing/platform-news-opt-out';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { PlatformEmailLogService } from '../email/platform-email-log.service';

import { AdminGuard } from './admin.guard';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Env } from '../../config/env.schema';
import type {
  PlatformEmailBodyDto,
  PlatformEmailLogPageDto,
  PlatformEmailProblemDto,
  PlatformEmailStatsDto,
} from '@storageos/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ['sent', 'delivered', 'bounced', 'failed', 'suppressed', 'complained'];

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

  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="correos-enviados.csv"')
  exportCsv(
    @Query('search') search?: string,
    @Query('tenantId') tenantId?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
    @Query('announcementId') announcementId?: string,
  ): Promise<string> {
    return this.log.exportCsv(this.filters({ search, tenantId, kind, status, announcementId }));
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
  ): Promise<PlatformEmailLogPageDto> {
    return this.log.list({
      ...this.filters({ cursor, search, tenantId, kind, status, announcementId }),
      ...(limit ? { limit: Number(limit) || 50 } : {}),
    });
  }

  @Get(':id/body')
  body(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformEmailBodyDto> {
    return this.log.body(id);
  }

  /** Vuelve a enviar el mismo correo a la misma dirección (queda como uno nuevo). */
  @Post(':id/resend')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  async resend(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ suppressed: string | null }> {
    const mail = await this.log.forResend(id);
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
    if (commercial && (await platformNewsOptOutOf(this.admin, mail.recipient))) {
      throw new ConflictException({
        code: 'recipient_opted_out',
        message:
          'No se reenvía: esta dirección se dio de baja de las novedades y ofertas de TrasterOS.',
      });
    }
    const headers = unsubscribe
      ? platformUnsubscribeHeaders(unsubscribe, this.config.get('API_BASE_URL', { infer: true }))
      : null;
    const result = await this.email.sendRendered({
      to: mail.recipient,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      ...(headers ? { headers } : {}),
      ...(mail.kind ? { kind: mail.kind } : {}),
      ...(mail.announcementId ? { announcementId: mail.announcementId } : {}),
    });
    return { suppressed: result.suppressed ?? null };
  }

  private filters(q: {
    cursor?: string | undefined;
    search?: string | undefined;
    tenantId?: string | undefined;
    kind?: string | undefined;
    status?: string | undefined;
    announcementId?: string | undefined;
  }) {
    const { cursor, search, tenantId, kind, status, announcementId } = q;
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
    if (kind && !(PLATFORM_EMAIL_KINDS as readonly string[]).includes(kind)) {
      throw new BadRequestException({ code: 'invalid_kind', message: 'Tipo de correo no válido' });
    }
    return {
      ...(cursor ? { cursor } : {}),
      ...(search ? { search } : {}),
      ...(tenantId ? { tenantId } : {}),
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(announcementId ? { announcementId } : {}),
    };
  }
}
