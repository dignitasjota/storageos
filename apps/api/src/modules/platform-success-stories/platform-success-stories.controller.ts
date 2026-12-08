import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  CreateSuccessStorySchema,
  RequestSuccessStoryImageSchema,
  UpdateSuccessStorySchema,
  type PublicSuccessStoryDto,
  type PublicSuccessStorySummaryDto,
  type SuccessStoryDto,
  type SuccessStoryImageUploadDto,
  type SuccessStoryPreviewDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { PlatformSuccessStoriesService } from './platform-success-stories.service';

class CreateStoryDto extends createZodDto(CreateSuccessStorySchema) {}
class UpdateStoryDto extends createZodDto(UpdateSuccessStorySchema) {}
class ImageUploadDto extends createZodDto(RequestSuccessStoryImageSchema) {}

/** Casos de éxito publicados de trasteros.pro. */
@Public()
@Controller('platform-success-stories')
export class PlatformSuccessStoriesPublicController {
  constructor(private readonly service: PlatformSuccessStoriesService) {}

  @Get()
  list(): Promise<PublicSuccessStorySummaryDto[]> {
    return this.service.listPublished();
  }

  /** Vista previa de un borrador con el enlace firmado del panel (30 min). */
  @Get('preview/:token')
  preview(@Param('token') token: string): Promise<PublicSuccessStoryDto> {
    return this.service.getPreview(token);
  }

  @Get(':slug')
  get(@Param('slug') slug: string): Promise<PublicSuccessStoryDto> {
    return this.service.getPublished(slug);
  }

  /** Dirección actual de una dirección antigua (308 en la web). 404 si no hay. */
  @Get(':slug/redirect')
  redirect(@Param('slug') slug: string): Promise<{ slug: string }> {
    return this.service.redirectFor(slug);
  }
}

/** Panel admin → Casos de éxito. Leer: super admins; escribir y publicar: rol superadmin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform/success-stories')
export class PlatformSuccessStoriesAdminController {
  constructor(private readonly service: PlatformSuccessStoriesService) {}

  @Get()
  list(): Promise<SuccessStoryDto[]> {
    return this.service.list();
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<SuccessStoryDto> {
    return this.service.get(id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_created')
  @Post()
  create(@Body() body: CreateStoryDto): Promise<SuccessStoryDto> {
    return this.service.create(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_updated')
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateStoryDto,
  ): Promise<SuccessStoryDto> {
    return this.service.update(id, body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_deleted')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.service.remove(id);
  }

  /** Enlace temporal para ver el caso como el visitante, aunque no esté publicado. */
  @Post(':id/preview')
  @HttpCode(HttpStatus.OK)
  preview(@Param('id', new ParseUUIDPipe()) id: string): Promise<SuccessStoryPreviewDto> {
    return this.service.previewLink(id);
  }

  /** Imagen del caso (logo, portada, redes o de un bloque): se sube directa al almacenamiento. */
  @RequireSuperadmin()
  @Post(':id/images/upload-url')
  @HttpCode(HttpStatus.OK)
  async imageUploadUrl(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ImageUploadDto,
  ): Promise<SuccessStoryImageUploadDto> {
    const up = await this.service.requestImageUpload(id, {
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      ...(body.fileName ? { fileName: body.fileName } : {}),
    });
    return { ...up, requiredHeaders: { 'Content-Type': body.mimeType } };
  }
}
