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
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApplySuccessStoryMetricsSchema,
  CreateSuccessStorySchema,
  LinkSuccessStoryTenantSchema,
  RequestSuccessStoryImageSchema,
  SUCCESS_STORY_FEATURE_SLUGS,
  SuccessStoryEventSchema,
  UpdateSuccessStorySchema,
  parseSuccessStoryStatsPeriod,
  type PublicSuccessStoryDto,
  type PublicSuccessStoryFeatureUseDto,
  type PublicSuccessStorySummaryDto,
  type SuccessStoryDto,
  type SuccessStoryImageUploadDto,
  type SuccessStoryPreviewDto,
  type SuccessStoryStatsDto,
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
class LinkTenantDto extends createZodDto(LinkSuccessStoryTenantSchema) {}
class ApplyMetricsDto extends createZodDto(ApplySuccessStoryMetricsSchema) {}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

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

  /** El caso destacado en la portada de trasteros.pro (null si no hay). */
  @Get('featured')
  async featured(): Promise<{ story: PublicSuccessStorySummaryDto | null }> {
    return { story: await this.service.featured() };
  }

  /** Recuadro «Así lo usa…» de una página de funcionalidad. */
  @Get('features/:featureSlug')
  async featureUses(
    @Param('featureSlug') featureSlug: string,
  ): Promise<PublicSuccessStoryFeatureUseDto[]> {
    if (!(SUCCESS_STORY_FEATURE_SLUGS as readonly string[]).includes(featureSlug)) return [];
    return this.service.featureUses(featureSlug);
  }

  /**
   * Visita o clic en «Pide una demo», «Prueba gratis» o «Visitar su web»: solo
   * se suma uno al día (sin datos de quien visita). Siempre 204.
   */
  @Post(':slug/events')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async event(@Param('slug') slug: string, @Body() body: unknown): Promise<void> {
    const parsed = SuccessStoryEventSchema.safeParse(body);
    if (!parsed.success || !SLUG_RE.test(slug)) return;
    await this.service.recordEvent(slug, parsed.data.type);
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

  /** Resultados del caso: visitas, clics, formularios y leads (30 o 90 días, o todo). */
  @Get(':id/stats')
  stats(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('period') period?: string,
  ): Promise<SuccessStoryStatsDto> {
    return this.service.stats(id, parseSuccessStoryStatsPeriod(period));
  }

  /** Centro (tenant) del que salen las cifras calculadas (null = ninguno). */
  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_tenant_linked')
  @Put(':id/tenant')
  linkTenant(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: LinkTenantDto,
  ): Promise<SuccessStoryDto> {
    return this.service.linkTenant(id, body.tenantId);
  }

  /** «Calcular con los datos del centro»: propuestas, no cambia lo publicado. */
  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_metrics_calculated')
  @Post(':id/metrics/calculate')
  @HttpCode(HttpStatus.OK)
  calculate(@Param('id', new ParseUUIDPipe()) id: string): Promise<SuccessStoryDto> {
    return this.service.calculate(id);
  }

  /** Publica las cifras elegidas del último cálculo, fijadas con su fecha. */
  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_metrics_applied')
  @Post(':id/metrics/apply')
  @HttpCode(HttpStatus.OK)
  applyMetrics(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: ApplyMetricsDto,
  ): Promise<SuccessStoryDto> {
    return this.service.applyMetrics(id, body.placements);
  }

  /** «Recalcular»: actualiza a mano las cifras calculadas publicadas. */
  @RequireSuperadmin()
  @AdminAudit('admin.platform.success_story_metrics_recalculated')
  @Post(':id/metrics/recalculate')
  @HttpCode(HttpStatus.OK)
  recalculate(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<SuccessStoryDto & { updated: number }> {
    return this.service.recalculate(id);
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
