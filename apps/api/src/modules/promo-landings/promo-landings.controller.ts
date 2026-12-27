import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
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
  type BlogCoverUploadResponseDto,
  CreatePromoLandingSchema,
  DraftPromoLandingSchema,
  type PromoLandingDraftDto,
  type PromoLandingDto,
  type PromoLandingPreviewDto,
  type PromoLandingStatsDto,
  RequestBlogCoverUploadSchema,
  SetPromoLandingImageSchema,
  UpdatePromoLandingSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { userCan } from '../../common/guards/permissions.guard';

import { PromoLandingsService } from './promo-landings.service';

class CreatePromoLandingDto extends createZodDto(CreatePromoLandingSchema) {}
class UpdatePromoLandingDto extends createZodDto(UpdatePromoLandingSchema) {}
class RequestPromoImageUploadDto extends createZodDto(RequestBlogCoverUploadSchema) {}
class SetPromoLandingImageDto extends createZodDto(SetPromoLandingImageSchema) {}
class DraftPromoLandingDto extends createZodDto(DraftPromoLandingSchema) {}

/** Landings de promoción de la web del tenant (lado staff). Feature `web_premium`. */
@RequireFeature('web_premium')
@Controller('promo-landings')
export class PromoLandingsController {
  constructor(private readonly promos: PromoLandingsService) {}

  @RequirePermission('settings:read')
  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<PromoLandingDto[]> {
    return this.promos.list(user.tenantId);
  }

  /** Borrador con IA de los textos (no guarda nada; gasta una consulta del asistente). */
  @RequirePermission('settings:manage')
  @Post('draft')
  @HttpCode(HttpStatus.OK)
  draft(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: DraftPromoLandingDto,
  ): Promise<PromoLandingDraftDto> {
    return this.promos.draft(user.tenantId, user.sub, body);
  }

  @RequirePermission('settings:read')
  @Get(':id/stats')
  stats(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('days') days?: string,
  ): Promise<PromoLandingStatsDto> {
    // Los resultados llevan ingresos: hace falta poder ver facturas o cobros.
    if (!userCan(user, 'invoices:read') && !userCan(user, 'payments:read')) {
      throw new ForbiddenException({
        code: 'insufficient_permission',
        message: 'Para ver los resultados hace falta permiso para ver facturas o cobros.',
        details: { requiredPermissions: ['invoices:read'] },
      });
    }
    const n = Number(days ?? 30);
    return this.promos.stats(
      user.tenantId,
      id,
      Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 0), 3650) : 30,
    );
  }

  @RequirePermission('settings:read')
  @Get(':id')
  detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PromoLandingDto> {
    return this.promos.detail(user.tenantId, id);
  }

  @RequirePermission('settings:manage')
  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreatePromoLandingDto,
  ): Promise<PromoLandingDto> {
    return this.promos.create(user.tenantId, body, user.sub);
  }

  @RequirePermission('settings:manage')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdatePromoLandingDto,
  ): Promise<PromoLandingDto> {
    return this.promos.update(user.tenantId, id, body, user.sub);
  }

  /** Enlace de vista previa (también de un borrador), válido 30 minutos. */
  @RequirePermission('settings:read')
  @Post(':id/preview')
  @HttpCode(HttpStatus.OK)
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PromoLandingPreviewDto> {
    return this.promos.previewLink(user.tenantId, id);
  }

  @RequirePermission('settings:manage')
  @Post(':id/duplicate')
  duplicate(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PromoLandingDto> {
    return this.promos.duplicate(user.tenantId, id, user.sub);
  }

  @RequirePermission('settings:manage')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.promos.remove(user.tenantId, id, user.sub);
  }

  @RequirePermission('settings:manage')
  @Post(':id/image/upload-url')
  @HttpCode(HttpStatus.OK)
  async requestImageUploadUrl(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: RequestPromoImageUploadDto,
  ): Promise<BlogCoverUploadResponseDto> {
    const { uploadUrl, key, expiresIn, formFields } = await this.promos.requestImageUploadUrl({
      tenantId: user.tenantId,
      id,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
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
  @Put(':id/image')
  setImage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SetPromoLandingImageDto,
  ): Promise<PromoLandingDto> {
    return this.promos.setImage(user.tenantId, id, body.heroImageKey);
  }
}
