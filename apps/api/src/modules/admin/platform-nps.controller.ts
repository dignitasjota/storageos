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
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  AnnouncementSegmentSchema,
  CreateNpsSurveySchema,
  SubmitNpsResponseSchema,
  UpdateNpsSurveySettingsSchema,
  type AnnouncementPreviewDto,
  type NpsSurveyDetailDto,
  type NpsSurveyDto,
  type PublicNpsSurveyDto,
  type TenantFollowupDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { PlatformNpsService } from './platform-nps.service';
import { RequireSuperadmin } from './require-superadmin.decorator';

class CreateNpsSurveyDto extends createZodDto(CreateNpsSurveySchema) {}
class NpsPreviewDto extends createZodDto(z.object({ segment: AnnouncementSegmentSchema })) {}
class NpsSettingsDto extends createZodDto(UpdateNpsSurveySettingsSchema) {}
class SubmitNpsDto extends createZodDto(SubmitNpsResponseSchema) {}

/** Encuestas de satisfacción a los tenants (escribir: rol superadmin). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/nps-surveys')
export class PlatformNpsAdminController {
  constructor(private readonly nps: PlatformNpsService) {}

  @Get()
  list(): Promise<NpsSurveyDto[]> {
    return this.nps.list();
  }

  /** A cuántos correos llegaría (sin enviar), con lo que se queda fuera y por qué. */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() body: NpsPreviewDto): Promise<AnnouncementPreviewDto> {
    return this.nps.preview(body.segment);
  }

  @Post()
  @RequireSuperadmin()
  @AdminAudit('admin.nps.created', 'nps_survey', { values: true })
  create(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: CreateNpsSurveyDto,
  ): Promise<NpsSurveyDto> {
    return this.nps.create(body, admin.sub);
  }

  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<NpsSurveyDetailDto> {
    return this.nps.detail(id);
  }

  @Post(':id/send')
  @RequireSuperadmin()
  @AdminAudit('admin.nps.sent', 'nps_survey', { result: true })
  @HttpCode(HttpStatus.OK)
  send(@Param('id', new ParseUUIDPipe()) id: string): Promise<NpsSurveyDto> {
    return this.nps.send(id);
  }

  /** Recordatorio y encuesta continua. */
  @Post(':id/settings')
  @RequireSuperadmin()
  @AdminAudit('admin.nps.settings_changed', 'nps_survey', { values: true })
  @HttpCode(HttpStatus.OK)
  settings(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: NpsSettingsDto,
  ): Promise<NpsSurveyDto> {
    return this.nps.updateSettings(id, body);
  }

  /** Crea un seguimiento del tenant desde una respuesta de nota baja. */
  @Post('answers/:responseId/followup')
  @RequireSuperadmin()
  @AdminAudit('admin.nps.followup_created', 'nps_survey')
  createFollowup(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('responseId', new ParseUUIDPipe()) responseId: string,
  ): Promise<TenantFollowupDto> {
    return this.nps.createFollowup(responseId, admin.sub);
  }

  @Post(':id/close')
  @RequireSuperadmin()
  @AdminAudit('admin.nps.closed', 'nps_survey')
  @HttpCode(HttpStatus.OK)
  close(@Param('id', new ParseUUIDPipe()) id: string): Promise<NpsSurveyDto> {
    return this.nps.close(id);
  }

  @Delete(':id')
  @RequireSuperadmin()
  @AdminAudit('admin.nps.deleted', 'nps_survey')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.nps.remove(id);
  }
}

/** El enlace de la encuesta (sin sesión). */
@Public()
@Controller('public/platform-nps')
export class PlatformNpsPublicController {
  constructor(private readonly nps: PlatformNpsService) {}

  @Get(':token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  get(@Param('token') token: string): Promise<PublicNpsSurveyDto> {
    return this.nps.publicGet(token);
  }

  @Post(':token')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  submit(@Param('token') token: string, @Body() body: SubmitNpsDto): Promise<PublicNpsSurveyDto> {
    return this.nps.publicSubmit(token, body);
  }
}
