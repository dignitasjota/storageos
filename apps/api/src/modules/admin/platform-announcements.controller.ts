import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  AdminDirectFileUploadSchema,
  AnnouncementPreviewSchema,
  AnnouncementTestSendSchema,
  SavePlatformAnnouncementSchema,
  SendPlatformAnnouncementSchema,
  type AdminBroadcastResultDto,
  type AnnouncementAudienceDto,
  type AnnouncementPreviewDto,
  type AnnouncementRecipientsPageDto,
  type AnnouncementTestSendResultDto,
  type PlatformAnnouncementDto,
  type PlatformAnnouncementPageDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAuditRead } from './admin-audit.decorator';
import { AdminCommsService } from './admin-comms.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { PlatformAnnouncementsService } from './platform-announcements.service';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Request } from 'express';

class SaveAnnouncementDto extends createZodDto(SavePlatformAnnouncementSchema) {}
class SendAnnouncementDto extends createZodDto(SendPlatformAnnouncementSchema) {}
class PreviewDto extends createZodDto(AnnouncementPreviewSchema) {}
class DirectFileUploadDto extends createZodDto(AdminDirectFileUploadSchema) {}
class TestSendDto extends createZodDto(AnnouncementTestSendSchema) {}

function meta(admin: AuthenticatedSuperAdmin, req: Request) {
  return {
    superAdminId: admin.sub,
    ipAddress: req.ip ?? null,
    userAgent: req.header('user-agent') ?? null,
  };
}

/** Historial de anuncios a los tenants (escribir: rol superadmin). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class PlatformAnnouncementsController {
  constructor(
    private readonly announcements: PlatformAnnouncementsService,
    private readonly comms: AdminCommsService,
  ) {}

  /**
   * Historial por páginas (`?cursor=&search=&status=&origin=`). `origin`:
   * `campaign` (Anuncios) o `direct` (mensajes uno a uno desde Tenants o Pruebas).
   */
  @Get('announcements/history')
  list(
    @Query('cursor') cursor?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('origin') origin?: string,
  ): Promise<PlatformAnnouncementPageDto> {
    return this.announcements.list({ cursor, search, status, origin });
  }

  @Post('announcements/preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() body: PreviewDto): Promise<AnnouncementPreviewDto> {
    return this.announcements.preview(body);
  }

  /** «Ver a quién»: la lista completa del público y quién se queda fuera y por qué. */
  @Post('announcements/audience')
  @HttpCode(HttpStatus.OK)
  audience(@Body() body: PreviewDto): Promise<AnnouncementAudienceDto> {
    return this.announcements.describeAudience(body);
  }

  /** «Enviarme una prueba» (a quien lo pide, con los datos de un destinatario real). */
  @Post('announcements/test-send')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  testSend(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: TestSendDto,
    @Req() req: Request,
  ): Promise<AnnouncementTestSendResultDto> {
    return this.announcements.testSend(body, meta(admin, req));
  }

  @Post('announcements/drafts')
  @RequireSuperadmin()
  create(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: SaveAnnouncementDto,
    @Req() req: Request,
  ): Promise<PlatformAnnouncementDto> {
    return this.announcements.create(body, meta(admin, req));
  }

  @Get('announcements/:id')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformAnnouncementDto> {
    return this.announcements.get(id);
  }

  /** Destinatarios de un anuncio (`?filter=&search=&cursor=`). */
  @AdminAuditRead('admin.announcement.recipients_viewed', 'announcement', { once: true })
  @Get('announcements/:id/recipients')
  recipients(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('filter') filter?: string,
    @Query('search') search?: string,
    @Query('cursor') cursor?: string,
  ): Promise<AnnouncementRecipientsPageDto> {
    return this.announcements.recipients(id, {
      ...(filter ? { filter } : {}),
      ...(search ? { search } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  @AdminAuditRead('admin.announcement.recipients_exported', 'announcement')
  @Get('announcements/:id/recipients/csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="destinatarios-anuncio.csv"')
  recipientsCsv(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('filter') filter?: string,
    @Query('search') search?: string,
  ): Promise<string> {
    return this.announcements.recipientsCsv(id, {
      ...(filter ? { filter } : {}),
      ...(search ? { search } : {}),
    });
  }

  /** «Reanudar»: encola de nuevo solo a los pendientes cuyo correo no ha salido. */
  @Post('announcements/:id/resume')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  resume(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<AdminBroadcastResultDto> {
    return this.announcements.resume(id, meta(admin, req));
  }

  @Put('announcements/:id')
  @RequireSuperadmin()
  update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SaveAnnouncementDto,
    @Req() req: Request,
  ): Promise<PlatformAnnouncementDto> {
    return this.announcements.update(id, body, meta(admin, req));
  }

  @Delete('announcements/:id')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.announcements.remove(id, meta(admin, req));
  }

  @Post('announcements/:id/duplicate')
  @RequireSuperadmin()
  duplicate(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<PlatformAnnouncementDto> {
    return this.announcements.duplicate(id, meta(admin, req));
  }

  @Post('announcements/:id/send')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  send(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SendAnnouncementDto,
    @Req() req: Request,
  ): Promise<PlatformAnnouncementDto> {
    return this.announcements.send(id, body.scheduledFor, meta(admin, req));
  }

  @Post('announcements/:id/cancel')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<PlatformAnnouncementDto> {
    return this.announcements.cancel(id, meta(admin, req));
  }

  /** Un programado vuelve a borrador. */
  @Post('announcements/:id/unschedule')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  unschedule(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<PlatformAnnouncementDto> {
    return this.announcements.unschedule(id, meta(admin, req));
  }

  @Post('announcements/:id/resend-missing')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  resendMissing(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<AdminBroadcastResultDto> {
    return this.announcements.resendMissing(id, meta(admin, req));
  }

  /** Subida de un adjunto del correo directo a un tenant (el soporte también le escribe). */
  @Post('tenants/:id/email/upload-url')
  @HttpCode(HttpStatus.OK)
  uploadUrl(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: DirectFileUploadDto) {
    return this.comms.requestDirectFileUpload(id, body);
  }
}
