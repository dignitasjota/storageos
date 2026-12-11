import {
  BadRequestException,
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
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ConfirmHelpImageSchema,
  CreateHelpTopicSchema,
  HELP_TOPIC_ID_RE,
  ReportHelpMissSchema,
  RequestHelpImageUploadSchema,
  UpdateHelpTopicSchema,
  type AdminHelpMissDto,
  type AdminHelpTopicDto,
  type HelpImageUploadDto,
  type HelpTopicDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import {
  CurrentSuperAdmin,
  type AuthenticatedSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';

import { HelpMissesService } from './help-misses.service';
import { HelpTopicsService } from './help-topics.service';

import type { Request } from 'express';

class CreateHelpTopicDto extends createZodDto(CreateHelpTopicSchema) {}
class UpdateHelpTopicDto extends createZodDto(UpdateHelpTopicSchema) {}
class ReportHelpMissDto extends createZodDto(ReportHelpMissSchema) {}
class ConfirmHelpImageDto extends createZodDto(ConfirmHelpImageSchema) {}
class RequestHelpImageUploadDto extends createZodDto(RequestHelpImageUploadSchema) {}

function parseTopicId(topicId: string): string {
  if (topicId.length > 60 || !HELP_TOPIC_ID_RE.test(topicId)) {
    throw new BadRequestException({ code: 'invalid_help_topic', message: 'Guía no válida' });
  }
  return topicId;
}

/** Guías de «Cómo funciona» para cualquier usuario del panel del tenant. */
@Controller('help-topics')
export class HelpTopicsController {
  constructor(
    private readonly service: HelpTopicsService,
    private readonly misses: HelpMissesService,
  ) {}

  /** Una búsqueda sin resultado, o una pantalla sin guía (para saber qué guía escribir). */
  @Post('misses')
  @HttpCode(HttpStatus.NO_CONTENT)
  async reportMiss(@Body() body: ReportHelpMissDto): Promise<void> {
    await this.misses.record(body);
  }

  @Get()
  list(): Promise<HelpTopicDto[]> {
    return this.service.listForTenant();
  }
}

/** Edición de las guías desde el panel de administración (escribir: superadmin). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/help-topics')
export class AdminHelpTopicsController {
  constructor(
    private readonly service: HelpTopicsService,
    private readonly misses: HelpMissesService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  @Get()
  list(): Promise<AdminHelpTopicDto[]> {
    return this.service.listForAdmin();
  }

  /** Lo que los tenants buscan y no encuentran. */
  @Get('misses')
  listMisses(): Promise<AdminHelpMissDto[]> {
    return this.misses.list();
  }

  @AdminAudit('admin.help_topic.miss_resolved')
  @RequireSuperadmin()
  @Post('misses/:missId/resolve')
  @HttpCode(HttpStatus.NO_CONTENT)
  resolveMiss(@Param('missId', ParseUUIDPipe) missId: string): Promise<void> {
    return this.misses.resolve(missId);
  }

  @AdminAudit('admin.help_topic.miss_deleted')
  @RequireSuperadmin()
  @Delete('misses/:missId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMiss(@Param('missId', ParseUUIDPipe) missId: string): Promise<void> {
    return this.misses.remove(missId);
  }

  @RequireSuperadmin()
  @Post('image-upload-url')
  @HttpCode(HttpStatus.OK)
  requestImageUpload(@Body() body: RequestHelpImageUploadDto): Promise<HelpImageUploadDto> {
    return this.service.requestImageUpload(body.mimeType);
  }

  /** Comprueba la imagen recién subida antes de guardarla en una guía. */
  @AdminAudit('admin.help_topic.image_confirmed')
  @RequireSuperadmin()
  @Post('image-confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmImage(@Body() body: ConfirmHelpImageDto): Promise<void> {
    await this.service.confirmImage(body.key);
  }

  @RequireSuperadmin()
  @Post()
  async create(
    @Body() body: CreateHelpTopicDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminHelpTopicDto> {
    const topic = await this.service.create(body);
    await this.record(admin, req, 'admin.help_topic.created', topic.id, Object.keys(body));
    return topic;
  }

  @RequireSuperadmin()
  @Put(':topicId')
  async update(
    @Param('topicId') topicId: string,
    @Body() body: UpdateHelpTopicDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminHelpTopicDto> {
    const { topic, changed } = await this.service.update(parseTopicId(topicId), body);
    // Sin cambios reales no queda rastro; con ellos, qué campos y si se ocultó o publicó.
    if (changed.length > 0) {
      await this.record(admin, req, 'admin.help_topic.updated', topic.id, changed, {
        ...(changed.includes('hidden') ? { hidden: topic.hidden } : {}),
        ...(changed.includes('published') ? { published: topic.published } : {}),
      });
    }
    return topic;
  }

  @RequireSuperadmin()
  @Delete(':topicId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('topicId') topicId: string,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<void> {
    const id = parseTopicId(topicId);
    const kind = await this.service.remove(id);
    if (kind === 'deleted') await this.record(admin, req, 'admin.help_topic.deleted', id, []);
    else if (kind === 'reset') await this.record(admin, req, 'admin.help_topic.reset', id, []);
  }

  private async record(
    admin: AuthenticatedSuperAdmin,
    req: Request,
    action: string,
    topicId: string,
    fields: string[],
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.audit.record({
      superAdminId: admin.sub,
      action,
      targetType: 'PlatformHelpTopic',
      changes: { topicId, ...(fields.length > 0 ? { fields } : {}), ...extra },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }
}
