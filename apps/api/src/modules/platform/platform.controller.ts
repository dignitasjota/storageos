import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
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
  UseInterceptors,
} from '@nestjs/common';
import {
  LegalSlugEnum,
  PlatformHomeTextsSchema,
  SaveLegalDocumentSchema,
  UpsertPlatformBannerSchema,
  PlatformBannerReachSchema,
  UpdatePlatformFounderOfferSchema,
  RequestPlatformLogoUploadSchema,
  RequestPlatformOgUploadSchema,
  SetPlatformLogoSchema,
  UpdatePlatformFooterSchema,
  UpdatePlatformSeoSchema,
  SetPlatformGa4ApiSecretSchema,
  type LegalDocumentDto,
  type LegalFillDataDto,
  type LegalVersionContentDto,
  type LegalVersionDto,
  type PendingLegalVersionDto,
  type LegalSlug,
  type AdminPlatformBannerDto,
  type PlatformBannerDto,
  type PlatformBannerListDto,
  type PlatformBannerReachDto,
  type PlatformFounderOfferDto,
  type PlatformLogoUploadDto,
  type PlatformWebsiteDto,
  type SuperAdminNotificationDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { CurrentSuperAdmin } from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { PlatformService } from './platform.service';
import { RevalidatePlatformWebInterceptor } from './revalidate-web.interceptor';

import type { Request } from 'express';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class UpsertBannerDto extends createZodDto(UpsertPlatformBannerSchema) {}
class BannerReachDto extends createZodDto(PlatformBannerReachSchema) {}
class UpdateLegalDto extends createZodDto(SaveLegalDocumentSchema) {}
class UpdateHomeDto extends createZodDto(PlatformHomeTextsSchema) {}
class UpdateFounderOfferDto extends createZodDto(UpdatePlatformFounderOfferSchema) {}
class RequestLogoUploadDto extends createZodDto(RequestPlatformLogoUploadSchema) {}
class RequestOgUploadDto extends createZodDto(RequestPlatformOgUploadSchema) {}
class SetLogoDto extends createZodDto(SetPlatformLogoSchema) {}
class UpdateFooterDto extends createZodDto(UpdatePlatformFooterSchema) {}
class UpdateSeoDto extends createZodDto(UpdatePlatformSeoSchema) {}
class SetGa4ApiSecretDto extends createZodDto(SetPlatformGa4ApiSecretSchema) {}

function parseSlug(slug: string): LegalSlug {
  const parsed = LegalSlugEnum.safeParse(slug);
  if (!parsed.success) {
    throw new BadRequestException({ code: 'invalid_legal_slug', message: 'Documento no válido' });
  }
  return parsed.data;
}

/** Banners que ve el usuario del tenant en su panel. */
@Controller('platform-banner')
export class PlatformBannerPublicController {
  constructor(private readonly service: PlatformService) {}

  /** El primero que le toca y no ha cerrado (se mantiene para la web anterior). */
  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<PlatformBannerDto | null> {
    return this.service.getPublicBanner(user.tenantId, user.sub);
  }

  /** Todos los que le tocan, en orden y sin los que ha cerrado. */
  @Get('list')
  async list(@CurrentUser() user: AuthenticatedUser): Promise<PlatformBannerListDto> {
    return { items: await this.service.publicBanners(user.tenantId, user.sub) };
  }

  /**
   * Cerrar un banner: se guarda para el usuario (todos sus dispositivos). En
   * una sesión de soporte no se guarda: cerrar no cambia nada del tenant.
   */
  @Post(':id/dismiss')
  @HttpCode(HttpStatus.NO_CONTENT)
  async dismiss(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    if (user.impersonation) return;
    await this.service.dismissBanner({ tenantId: user.tenantId, userId: user.sub, bannerId: id });
  }

  /**
   * El panel ha enseñado el banner a este usuario (cifras del panel admin).
   * Una sesión de soporte no cuenta.
   */
  @Post(':id/seen')
  @HttpCode(HttpStatus.NO_CONTENT)
  async seen(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    if (user.impersonation) return;
    await this.service.recordBannerSeen({
      tenantId: user.tenantId,
      userId: user.sub,
      bannerId: id,
    });
  }

  /** El usuario ha pulsado el enlace del banner (una sesión de soporte no cuenta). */
  @Post(':id/click')
  @HttpCode(HttpStatus.NO_CONTENT)
  async click(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    if (user.impersonation) return;
    await this.service.recordBannerClick({
      tenantId: user.tenantId,
      userId: user.sub,
      bannerId: id,
    });
  }
}

/** Versiones de los legales que el tenant tiene que aceptar (banner del panel). */
@Controller('platform-legal-pending')
export class PlatformLegalPendingController {
  constructor(private readonly service: PlatformService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<PendingLegalVersionDto[]> {
    return this.service.pendingLegalForTenant(user.tenantId);
  }

  /** El texto exacto de la versión que se va a aceptar. */
  @Get(':versionId')
  version(
    @CurrentUser() user: AuthenticatedUser,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
  ): Promise<LegalVersionContentDto> {
    return this.service.getPendingLegalVersion(user.tenantId, versionId);
  }

  @Post(':versionId/accept')
  @HttpCode(HttpStatus.NO_CONTENT)
  async accept(
    @CurrentUser() user: AuthenticatedUser,
    @Param('versionId', new ParseUUIDPipe()) versionId: string,
    @Req() req: Request,
  ): Promise<void> {
    // La sesión de soporte va a nombre del propietario: aceptar por él dejaría
    // constancia de algo que no ha hecho.
    if (user.impersonation) {
      throw new ForbiddenException({
        code: 'not_allowed_while_impersonating',
        message:
          'Durante una sesión de soporte no se aceptan condiciones en nombre del negocio: tiene que hacerlo su propietario.',
      });
    }
    await this.service.acceptLegal({
      tenantId: user.tenantId,
      userId: user.sub,
      role: user.role,
      versionId,
      ipAddress: req.ip ?? null,
    });
  }
}

/** Documentos legales (términos, privacidad) — totalmente públicos (landing). */
@Public()
@Controller('platform-legal')
export class PlatformLegalPublicController {
  constructor(private readonly service: PlatformService) {}

  /** El texto de un cambio anunciado, tal como se publicó (enlace del correo). */
  @Get('versions/:id')
  version(@Param('id', new ParseUUIDPipe()) id: string): Promise<LegalVersionContentDto> {
    return this.service.getAnnouncedLegalVersion(id);
  }

  @Get(':slug')
  get(@Param('slug') slug: string): Promise<LegalDocumentDto> {
    return this.service.getLegal(parseSlug(slug));
  }
}

/** Oferta fundador de la web de TrasterOS (pública: la lee la landing). */
@Public()
@Controller('platform-founder-offer')
export class PlatformFounderOfferPublicController {
  constructor(private readonly service: PlatformService) {}

  @Get()
  async get(): Promise<{ offer: PlatformFounderOfferDto | null }> {
    return { offer: await this.service.getPublicFounderOffer() };
  }
}

/** Ajustes de la web de TrasterOS (logo). Públicos: los lee la landing. */
@Public()
@Controller('platform-website')
export class PlatformWebsitePublicController {
  constructor(private readonly service: PlatformService) {}

  @Get()
  get(): Promise<PlatformWebsiteDto> {
    return this.service.getWebsite();
  }
}

/** Gestión del banner + feed de notificaciones. Solo super admin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform')
export class PlatformAdminController {
  constructor(private readonly service: PlatformService) {}

  @Get('banners')
  listBanners(): Promise<AdminPlatformBannerDto[]> {
    return this.service.listBanners();
  }

  /** «Lo verán N tenants»: a cuántos llega un público antes de guardar el banner. */
  @Post('banners/reach')
  @HttpCode(HttpStatus.OK)
  bannerReach(@Body() body: BannerReachDto): Promise<PlatformBannerReachDto> {
    return this.service.bannerReach(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.banner_created', 'banner', { values: true, result: true })
  @Post('banners')
  createBanner(@Body() body: UpsertBannerDto): Promise<AdminPlatformBannerDto> {
    return this.service.createBanner(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.banner_updated', 'banner', { values: true, result: true })
  @Put('banners/:id')
  updateBanner(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpsertBannerDto,
  ): Promise<AdminPlatformBannerDto> {
    return this.service.updateBanner(id, body);
  }

  @RequireSuperadmin()
  // Responde 204 sin cuerpo, pero lo que decía el banner queda en el registro.
  @AdminAudit('admin.platform.banner_deleted', 'banner', { result: true })
  @Delete('banners/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteBanner(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminPlatformBannerDto> {
    return this.service.deleteBanner(id);
  }

  @Get('founder-offer')
  getFounderOffer(): Promise<PlatformFounderOfferDto> {
    return this.service.getFounderOffer();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.founder_offer_updated')
  @UseInterceptors(RevalidatePlatformWebInterceptor)
  @Put('founder-offer')
  updateFounderOffer(@Body() body: UpdateFounderOfferDto): Promise<PlatformFounderOfferDto> {
    return this.service.updateFounderOffer(body);
  }

  @Get('website')
  getWebsite(): Promise<PlatformWebsiteDto> {
    return this.service.getWebsite();
  }

  @RequireSuperadmin()
  @Post('website/logo-upload-url')
  @HttpCode(HttpStatus.OK)
  requestLogoUpload(@Body() body: RequestLogoUploadDto): Promise<PlatformLogoUploadDto> {
    return this.service.requestLogoUpload(body.mimeType);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.website_seo_updated')
  @UseInterceptors(RevalidatePlatformWebInterceptor)
  @Put('website/seo')
  updateSeo(@Body() body: UpdateSeoDto): Promise<PlatformWebsiteDto> {
    return this.service.updateSeo(body);
  }

  /** Clave de Measurement Protocol del GA4 de trasteros.pro (`''` la quita; nunca se devuelve). */
  @RequireSuperadmin()
  @AdminAudit('admin.platform.website_ga4_secret_updated')
  @Put('website/ga4-api-secret')
  setGa4ApiSecret(@Body() body: SetGa4ApiSecretDto): Promise<PlatformWebsiteDto> {
    return this.service.setGa4ApiSecret(body.secret);
  }

  @RequireSuperadmin()
  @Post('website/og-image-upload-url')
  @HttpCode(HttpStatus.OK)
  requestOgImageUpload(@Body() body: RequestOgUploadDto): Promise<PlatformLogoUploadDto> {
    return this.service.requestOgImageUpload(body.mimeType);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.website_og_image_updated')
  @UseInterceptors(RevalidatePlatformWebInterceptor)
  @Put('website/og-image')
  setOgImage(@Body() body: SetLogoDto): Promise<PlatformWebsiteDto> {
    return this.service.setOgImage(body.key);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.website_footer_updated')
  @UseInterceptors(RevalidatePlatformWebInterceptor)
  @Put('website/footer')
  updateFooter(@Body() body: UpdateFooterDto): Promise<PlatformWebsiteDto> {
    return this.service.updateFooter(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.website_home_updated')
  @UseInterceptors(RevalidatePlatformWebInterceptor)
  @Put('website/home')
  updateHome(@Body() body: UpdateHomeDto): Promise<PlatformWebsiteDto> {
    return this.service.updateHome(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.website_logo_updated')
  @UseInterceptors(RevalidatePlatformWebInterceptor)
  @Put('website/logo')
  setLogo(@Body() body: SetLogoDto): Promise<PlatformWebsiteDto> {
    return this.service.setLogo(body.key);
  }

  @Get('notifications')
  listNotifications(
    @CurrentSuperAdmin('sub') viewerId: string,
  ): Promise<SuperAdminNotificationDto[]> {
    return this.service.listNotifications(viewerId);
  }

  @Get('notifications/page')
  pageNotifications(
    @CurrentSuperAdmin('sub') viewerId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('unread') unread?: string,
  ): Promise<{ items: SuperAdminNotificationDto[]; nextCursor: string | null }> {
    if (cursor && !UUID_RE.test(cursor)) {
      throw new BadRequestException({ code: 'invalid_cursor', message: 'Cursor no válido' });
    }
    return this.service.pageNotifications({
      viewerId,
      ...(cursor ? { cursor } : {}),
      ...(limit ? { limit: Number(limit) || 30 } : {}),
      unread: unread === 'true',
    });
  }

  @Post('notifications/:id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(
    @CurrentSuperAdmin('sub') viewerId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.service.markRead(id, viewerId);
  }

  @Get('notifications/unread-count')
  unreadCount(@CurrentSuperAdmin('sub') viewerId: string): Promise<{ count: number }> {
    return this.service.unreadCount(viewerId);
  }

  @Post('notifications/read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markAllRead(@CurrentSuperAdmin('sub') viewerId: string): Promise<void> {
    await this.service.markAllRead(viewerId);
  }

  /** Datos fiscales de Facturación SaaS para rellenar los huecos de los textos. */
  @Get('legal-fill')
  legalFill(): Promise<LegalFillDataDto> {
    return this.service.legalFillData();
  }

  @Get('legal/:slug')
  getLegal(@Param('slug') slug: string): Promise<LegalDocumentDto> {
    return this.service.getLegalForAdmin(parseSlug(slug));
  }

  @Get('legal/:slug/versions')
  legalVersions(@Param('slug') slug: string): Promise<LegalVersionDto[]> {
    return this.service.listLegalVersions(parseSlug(slug));
  }

  @Get('legal/:slug/versions/:id')
  legalVersion(
    @Param('slug') slug: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<LegalVersionDto> {
    return this.service.getLegalVersion(parseSlug(slug), id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.legal_updated')
  @Put('legal/:slug')
  updateLegal(
    @Param('slug') slug: string,
    @Body() body: UpdateLegalDto,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<LegalDocumentDto> {
    return this.service.updateLegal(parseSlug(slug), body, superAdminId);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.legal_request_withdrawn')
  @Post('legal/:slug/versions/:id/withdraw')
  @HttpCode(HttpStatus.OK)
  withdrawLegalRequest(
    @Param('slug') slug: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<LegalVersionDto> {
    return this.service.withdrawLegalRequest(parseSlug(slug), id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.legal_notice_resent')
  @Post('legal/:slug/versions/:id/resend-notice')
  @HttpCode(HttpStatus.OK)
  resendLegalNotice(
    @Param('slug') slug: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<LegalVersionDto> {
    return this.service.resendLegalNotice(parseSlug(slug), id);
  }
}
