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
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ConfirmBlogImageSchema,
  CreatePlatformBlogPostSchema,
  ImportCommitSchema,
  ImportPreviewSchema,
  ImportTemplateQuerySchema,
  type ImportCommitDto,
  type ImportFormat,
  type ImportPreviewDto,
  type ImportTemplateDto,
  PlatformBlogSettingsSchema,
  RequestBlogImageUploadSchema,
  RequestPlatformBlogCoverSchema,
  RestorePlatformBlogVersionSchema,
  SetPlatformBlogCoverSchema,
  UpdatePlatformBlogPostSchema,
  isBotUserAgent,
  type BlogCoverUploadResponseDto,
  type BlogImageDto,
  type PlatformBlogPostDto,
  type PlatformBlogPostListItemDto,
  type PlatformBlogSettings,
  type PlatformBlogStatsDto,
  type PlatformBlogPreviewDto,
  type PlatformBlogLinkTargetsDto,
  type PlatformBlogSearchStatsDto,
  type PlatformBlogVersionDto,
  type PlatformBlogVersionSummaryDto,
  type PublicPlatformBlogPostDto,
  type PublicPlatformBlogPostSummaryDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { resolveImportCsv } from '../imports/import-engine';

import { PlatformBlogImportService } from './platform-blog-import.service';
import { PlatformBlogSearchService } from './platform-blog-search.service';
import { PlatformBlogService } from './platform-blog.service';

import type { Request } from 'express';

class ImportPreviewBody extends createZodDto(ImportPreviewSchema) {}
class ImportCommitBody extends createZodDto(ImportCommitSchema) {}
class CreatePostDto extends createZodDto(CreatePlatformBlogPostSchema) {}
class UpdatePostDto extends createZodDto(UpdatePlatformBlogPostSchema) {}
class CoverUploadDto extends createZodDto(RequestPlatformBlogCoverSchema) {}
class SetCoverDto extends createZodDto(SetPlatformBlogCoverSchema) {}
class ImageUploadDto extends createZodDto(RequestBlogImageUploadSchema) {}
class ConfirmImageDto extends createZodDto(ConfirmBlogImageSchema) {}
class SettingsDto extends createZodDto(PlatformBlogSettingsSchema) {}
class RestoreVersionDto extends createZodDto(RestorePlatformBlogVersionSchema) {}

/** Entradas publicadas del blog de trasteros.pro. */
@Public()
@Controller('platform-blog')
export class PlatformBlogPublicController {
  constructor(private readonly service: PlatformBlogService) {}

  @Get()
  list(): Promise<PublicPlatformBlogPostSummaryDto[]> {
    return this.service.listPublished();
  }

  /** Vista previa de un borrador con el enlace firmado del panel (30 min). */
  @Get('preview/:token')
  preview(@Param('token') token: string): Promise<PublicPlatformBlogPostDto> {
    return this.service.getPreview(token);
  }

  @Get(':slug')
  get(@Param('slug') slug: string): Promise<PublicPlatformBlogPostDto> {
    return this.service.getPublished(slug);
  }

  /**
   * Clic en una llamada a la acción de una entrada (solo se suma uno al día;
   * sin datos de quien hace clic). Siempre 204, también si la entrada no existe.
   */
  @Post(':slug/cta-click')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async ctaClick(@Param('slug') slug: string, @Req() req: Request): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(slug)) return;
    const agent = req.headers['user-agent'];
    if (agent && isBotUserAgent(agent)) return;
    await this.service.recordCtaClick(slug, req.ip ?? null);
  }

  /** Dirección actual de una dirección antigua (308 en la web). 404 si no hay. */
  @Get(':slug/redirect')
  redirect(@Param('slug') slug: string): Promise<{ slug: string }> {
    return this.service.redirectFor(slug);
  }
}

/** Panel admin → Blog de TrasterOS. Leer: super admins; escribir: rol superadmin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform/blog')
export class PlatformBlogAdminController {
  constructor(
    private readonly service: PlatformBlogService,
    private readonly search: PlatformBlogSearchService,
    private readonly importer: PlatformBlogImportService,
  ) {}

  @Get()
  list(): Promise<PlatformBlogPostListItemDto[]> {
    return this.service.list();
  }

  // Importar entradas desde CSV o Excel (en borrador; las repetidas se saltan).
  // Antes que las rutas con `:id`.

  @Get('import/template')
  async importTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    const parsed = ImportTemplateQuerySchema.safeParse({ format: format ?? undefined });
    const csv = this.importer.template();
    return parsed.success && parsed.data.format === 'xlsx'
      ? { csv, xlsx: await this.importer.templateXlsx() }
      : { csv };
  }

  @RequireSuperadmin()
  @Post('import/preview')
  @HttpCode(HttpStatus.OK)
  async importPreview(@Body() body: ImportPreviewBody): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.importer.preview(csv, body.columnMap ?? null);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_posts_imported')
  @Post('import/commit')
  @HttpCode(HttpStatus.OK)
  async importCommit(@Body() body: ImportCommitBody): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.importer.commit(csv, body.columnMap ?? null);
  }

  /** Tarjeta del final de las entradas y barra fija del móvil. */
  @Get('settings')
  settings(): Promise<PlatformBlogSettings> {
    return this.service.getSettings();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_settings_updated')
  @Put('settings')
  updateSettings(@Body() body: SettingsDto): Promise<PlatformBlogSettings> {
    return this.service.updateSettings(body);
  }

  /** Clics, formularios y altas de cada entrada (30 o 90 días). */
  @Get('stats')
  stats(@Query('days') days?: string): Promise<PlatformBlogStatsDto> {
    return this.service.stats(days === '90' ? 90 : 30);
  }

  /** Lo que dice Google de cada entrada (datos ya descargados de Search Console). */
  @Get('search-stats')
  searchStats(@Query('days') days?: string): Promise<PlatformBlogSearchStatsDto> {
    return this.search.stats(days === '90' ? 90 : 30);
  }

  /** Direcciones de entradas y casos, para comprobar los enlaces antes de publicar. */
  @Get('link-targets')
  linkTargets(): Promise<PlatformBlogLinkTargetsDto> {
    return this.service.linkTargets();
  }

  /** Imagen dentro del texto: se puede subir antes de guardar la entrada. */
  @RequireSuperadmin()
  @Post('images/upload-url')
  @HttpCode(HttpStatus.OK)
  async imageUploadUrl(@Body() body: ImageUploadDto): Promise<BlogCoverUploadResponseDto> {
    const { uploadUrl, key, expiresIn, formFields } = await this.service.requestImageUpload({
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      ...(body.fileName ? { fileName: body.fileName } : {}),
    });
    return {
      uploadUrl,
      formFields,
      key,
      expiresIn,
      requiredHeaders: { 'Content-Type': body.mimeType },
    };
  }

  @AdminAudit('admin.platform.blog_image_confirmed')
  @RequireSuperadmin()
  @Post('images/confirm')
  @HttpCode(HttpStatus.OK)
  confirmImage(@Body() body: ConfirmImageDto): Promise<BlogImageDto> {
    return this.service.confirmImage(body.key);
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformBlogPostDto> {
    return this.service.get(id);
  }

  @Get(':id/versions')
  versions(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformBlogVersionSummaryDto[]> {
    return this.service.listVersions(id);
  }

  @Get(':id/versions/:versionId')
  version(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
  ): Promise<PlatformBlogVersionDto> {
    return this.service.getVersion(id, versionId);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_post_restored')
  @Post(':id/versions/:versionId/restore')
  @HttpCode(HttpStatus.OK)
  restore(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
    @Body() body: RestoreVersionDto,
  ): Promise<PlatformBlogPostDto> {
    return this.service.restoreVersion(id, versionId, body.expectedUpdatedAt);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_post_created')
  @Post()
  create(@Body() body: CreatePostDto): Promise<PlatformBlogPostDto> {
    return this.service.create(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_post_updated')
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdatePostDto,
  ): Promise<PlatformBlogPostDto> {
    return this.service.update(id, body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_post_deleted')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.service.remove(id);
  }

  /** Enlace temporal para ver la entrada como el lector, aunque no esté publicada. */
  @Post(':id/preview')
  @HttpCode(HttpStatus.OK)
  preview(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformBlogPreviewDto> {
    return this.service.previewLink(id);
  }

  @RequireSuperadmin()
  @Post(':id/cover-upload-url')
  @HttpCode(HttpStatus.OK)
  async coverUploadUrl(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: CoverUploadDto,
  ): Promise<BlogCoverUploadResponseDto> {
    const { uploadUrl, key, expiresIn, formFields } = await this.service.requestCoverUpload({
      id,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      ...(body.fileName ? { fileName: body.fileName } : {}),
    });
    return {
      uploadUrl,
      formFields,
      key,
      expiresIn,
      requiredHeaders: { 'Content-Type': body.mimeType },
    };
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.blog_post_cover_set')
  @Put(':id/cover')
  setCover(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SetCoverDto,
  ): Promise<PlatformBlogPostDto> {
    return this.service.setCover(id, body.coverImageKey);
  }
}
