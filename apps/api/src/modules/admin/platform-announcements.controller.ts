import {
  Body,
  Controller,
  Delete,
  Get,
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
import {
  AdminDirectFileUploadSchema,
  AnnouncementPreviewSchema,
  SavePlatformAnnouncementSchema,
  SendPlatformAnnouncementSchema,
  type AdminBroadcastResultDto,
  type AnnouncementPreviewDto,
  type PlatformAnnouncementDto,
  type PlatformAnnouncementPageDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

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

  /** Historial por páginas (`?cursor=&search=&status=`). */
  @Get('announcements/history')
  list(
    @Query('cursor') cursor?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ): Promise<PlatformAnnouncementPageDto> {
    return this.announcements.list({ cursor, search, status });
  }

  @Post('announcements/preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() body: PreviewDto): Promise<AnnouncementPreviewDto> {
    return this.announcements.preview(body);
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
