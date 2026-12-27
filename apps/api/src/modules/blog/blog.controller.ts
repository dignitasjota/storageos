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
} from '@nestjs/common';
import {
  BlogSettingsSchema,
  type BlogSettingsDto,
  type BlogStatsDto,
  type BlogCoverUploadResponseDto,
  type BlogImageDto,
  type BlogPostDraftDto,
  type BlogPostDto,
  ConfirmBlogImageSchema,
  CreateBlogPostSchema,
  DraftBlogPostSchema,
  RequestBlogImageUploadSchema,
  RequestBlogCoverUploadSchema,
  SetBlogPostCoverSchema,
  UpdateBlogPostSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';

import { BlogService } from './blog.service';

class CreateBlogPostDto extends createZodDto(CreateBlogPostSchema) {}
class UpdateBlogPostDto extends createZodDto(UpdateBlogPostSchema) {}
class RequestBlogCoverUploadDto extends createZodDto(RequestBlogCoverUploadSchema) {}
class SetBlogPostCoverDto extends createZodDto(SetBlogPostCoverSchema) {}
class RequestBlogImageUploadDto extends createZodDto(RequestBlogImageUploadSchema) {}
class ConfirmBlogImageDto extends createZodDto(ConfirmBlogImageSchema) {}
class DraftBlogPostDto extends createZodDto(DraftBlogPostSchema) {}
class BlogSettingsBodyDto extends createZodDto(BlogSettingsSchema) {}

/** Gestión del blog del tenant (lado staff). Feature `web_premium`. */
@RequireFeature('web_premium')
@Controller('blog-posts')
export class BlogController {
  constructor(private readonly blog: BlogService) {}

  @RequirePermission('settings:read')
  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<BlogPostDto[]> {
    return this.blog.list(user.tenantId);
  }

  /** Borrador con IA (no guarda nada; gasta una consulta del asistente). */
  @RequirePermission('settings:manage')
  @Post('draft')
  @HttpCode(HttpStatus.OK)
  draft(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: DraftBlogPostDto,
  ): Promise<BlogPostDraftDto> {
    return this.blog.draft(user.tenantId, user.sub, body);
  }

  /** Llamada a la acción del final de las entradas y barra del móvil. */
  @RequirePermission('settings:read')
  @Get('settings')
  settings(@CurrentUser() user: AuthenticatedUser): Promise<BlogSettingsDto> {
    return this.blog.getSettings(user.tenantId);
  }

  @RequirePermission('settings:manage')
  @Put('settings')
  updateSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: BlogSettingsBodyDto,
  ): Promise<BlogSettingsDto> {
    return this.blog.updateSettings(user.tenantId, user.sub, body);
  }

  /** Visitas, clics, contactos y reservas de cada entrada (30 o 90 días). */
  @RequirePermission('settings:read')
  @Get('stats')
  stats(
    @CurrentUser() user: AuthenticatedUser,
    @Query('days') days?: string,
  ): Promise<BlogStatsDto> {
    return this.blog.stats(user.tenantId, days === '90' ? 90 : 30);
  }

  @RequirePermission('settings:read')
  @Get(':id')
  detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<BlogPostDto> {
    return this.blog.detail(user.tenantId, id);
  }

  @RequirePermission('settings:manage')
  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateBlogPostDto,
  ): Promise<BlogPostDto> {
    return this.blog.create(user.tenantId, body, user.sub);
  }

  @RequirePermission('settings:manage')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateBlogPostDto,
  ): Promise<BlogPostDto> {
    return this.blog.update(user.tenantId, id, body, user.sub);
  }

  @RequirePermission('settings:manage')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.blog.remove(user.tenantId, id, user.sub);
  }

  @RequirePermission('settings:manage')
  @Post('images/upload-url')
  @HttpCode(HttpStatus.OK)
  async requestImageUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: RequestBlogImageUploadDto,
  ): Promise<BlogCoverUploadResponseDto> {
    const { uploadUrl, key, expiresIn, formFields } = await this.blog.requestImageUploadUrl({
      tenantId: user.tenantId,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      ...(input.fileName ? { fileName: input.fileName } : {}),
    });
    return {
      uploadUrl,
      formFields,
      key,
      expiresIn,
      requiredHeaders: { 'Content-Type': input.mimeType },
    };
  }

  @RequirePermission('settings:manage')
  @Post('images/confirm')
  @HttpCode(HttpStatus.OK)
  confirmImage(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: ConfirmBlogImageDto,
  ): Promise<BlogImageDto> {
    return this.blog.confirmImage(user.tenantId, input.key);
  }

  @RequirePermission('settings:manage')
  @Post(':id/cover/upload-url')
  @HttpCode(HttpStatus.OK)
  async requestCoverUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: RequestBlogCoverUploadDto,
  ): Promise<BlogCoverUploadResponseDto> {
    const { uploadUrl, key, expiresIn, formFields } = await this.blog.requestCoverUploadUrl({
      tenantId: user.tenantId,
      id,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      ...(input.fileName ? { fileName: input.fileName } : {}),
    });
    return {
      uploadUrl,
      formFields,
      key,
      expiresIn,
      requiredHeaders: { 'Content-Type': input.mimeType },
    };
  }

  @RequirePermission('settings:manage')
  @Put(':id/cover')
  setCover(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SetBlogPostCoverDto,
  ): Promise<BlogPostDto> {
    return this.blog.setCover(user.tenantId, id, body.coverImageKey);
  }
}
