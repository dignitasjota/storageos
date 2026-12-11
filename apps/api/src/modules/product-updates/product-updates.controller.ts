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
  BadRequestException,
  ForbiddenException,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ProductUpdateCategoryEnum,
  ProductUpdatesDigestMonthSchema,
  RecordProductUpdateEventSchema,
  RequestProductUpdateImageUploadSchema,
  SetProductUpdateReactionSchema,
  UpsertProductUpdateSchema,
  type AdminProductUpdateDto,
  type ProductUpdateDto,
  type ProductUpdateReaction,
  type ProductUpdateStatsDto,
  type ProductUpdatesDigestAudienceDto,
  type ProductUpdatesDigestOverviewDto,
  type ProductUpdatesDigestPreviewDto,
  type ProductUpdatesDigestResultDto,
  type ProductUpdatesDigestTestResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { parsePageRequest } from '../../common/pagination';
import { AdminAudit, AdminAuditRead } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { ProductUpdatesDigestService } from './product-updates-digest.service';
import { ProductUpdatesService, type ProductUpdatesPageDto } from './product-updates.service';

import type { AuthenticatedUser } from '../../common/decorators/current-user.decorator';

class UpsertProductUpdateDto extends createZodDto(UpsertProductUpdateSchema) {}
class ImageUploadDto extends createZodDto(RequestProductUpdateImageUploadSchema) {}
class SetReactionDto extends createZodDto(SetProductUpdateReactionSchema) {}
class RecordEventDto extends createZodDto(RecordProductUpdateEventSchema) {}
class DigestMonthDto extends createZodDto(ProductUpdatesDigestMonthSchema) {}

/** Novedades vistas por cualquier usuario del tenant (sin permiso especial). */
@Controller('product-updates')
export class ProductUpdatesController {
  constructor(private readonly service: ProductUpdatesService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<ProductUpdateDto[]> {
    return this.service.listForUser(user.tenantId, user.sub);
  }

  /**
   * Por páginas (`?cursor=&limit=`), con la fecha hasta la que ya estaban
   * leídas. Filtros: `category` (new|improvement|fix), `search` (título y
   * texto) y `onlyMyPlan=1` (sin las de funciones que el negocio no tiene).
   */
  @Get('page')
  page(
    @CurrentUser() user: AuthenticatedUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('category') category?: string,
    @Query('search') search?: string,
    @Query('onlyMyPlan') onlyMyPlan?: string,
  ): Promise<ProductUpdatesPageDto> {
    const parsed = category ? ProductUpdateCategoryEnum.safeParse(category) : null;
    if (parsed && !parsed.success) {
      throw new BadRequestException({ code: 'invalid_category', message: 'Tipo no válido' });
    }
    const text = search?.trim().slice(0, 100);
    return this.service.pageForUser(user.tenantId, user.sub, parsePageRequest(cursor, limit), {
      ...(parsed?.success ? { category: parsed.data } : {}),
      ...(text ? { search: text } : {}),
      onlyMyPlan: onlyMyPlan === '1' || onlyMyPlan === 'true',
    });
  }

  /** La novedad destacada reciente y sin leer que se enseña al entrar (o null). */
  @Get('highlighted')
  async highlighted(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ update: ProductUpdateDto | null }> {
    return { update: await this.service.highlightedForUser(user.tenantId, user.sub) };
  }

  @Get('unread-count')
  unread(@CurrentUser() user: AuthenticatedUser): Promise<{ count: number }> {
    return this.service.unreadCount(user.tenantId, user.sub);
  }

  /** «¿Te ha sido útil?»: 👍 (`up`), 👎 (`down`) o quitarla (`null`). */
  @Put(':id/reaction')
  setReaction(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SetReactionDto,
  ): Promise<{ value: ProductUpdateReaction | null }> {
    // La respuesta es de la persona: el soporte que entra en su nombre no la
    // da por ella (ni cuenta en el recuento del panel admin).
    if (user.impersonation) {
      throw new ForbiddenException({
        code: 'not_allowed_while_impersonating',
        message: 'En una sesión de soporte no se guarda la respuesta del usuario.',
      });
    }
    return this.service.setReaction(user.tenantId, user.sub, id, body.value);
  }

  /** El usuario ha cerrado el aviso de la destacada: no se le vuelve a enseñar. */
  @Post(':id/highlight-seen')
  @HttpCode(HttpStatus.NO_CONTENT)
  async highlightSeen(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    // Igual que «visto»: el soporte no lo gasta por la persona suplantada.
    if (user.impersonation) return;
    await this.service.markHighlightSeen(user.tenantId, user.sub, id);
  }

  /**
   * Qué ha hecho con la novedad (`open` su enlace, `email` desde el resumen,
   * `view`, `trial`, `plans`): para las cifras del panel admin. En una sesión
   * de soporte no se cuenta.
   */
  @Post(':id/events')
  @HttpCode(HttpStatus.NO_CONTENT)
  async event(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RecordEventDto,
  ): Promise<void> {
    if (user.impersonation) return;
    await this.service.recordEvent(user.tenantId, user.sub, id, body.kind);
  }

  @Post('seen')
  @HttpCode(HttpStatus.NO_CONTENT)
  async seen(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    // El soporte de TrasterOS que entra en nombre del tenant no gasta la marca
    // de leído de la persona suplantada.
    if (user.impersonation) return;
    await this.service.markSeen(user.tenantId, user.sub);
  }

  /** Una novedad concreta (enlace directo `/updates?n=<id>`). */
  @Get(':id')
  detail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ProductUpdateDto> {
    return this.service.detailForUser(user.tenantId, user.sub, id);
  }
}

/** Gestión de las novedades (super admin; escribir solo el rol superadmin). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/product-updates')
export class AdminProductUpdatesController {
  constructor(
    private readonly service: ProductUpdatesService,
    private readonly digest: ProductUpdatesDigestService,
  ) {}

  @Get()
  list(): Promise<AdminProductUpdateDto[]> {
    return this.service.adminList();
  }

  /** Subida de la captura de una novedad (PNG, JPG o WebP, bucket público). */
  @Post('image-upload-url')
  @RequireSuperadmin()
  imageUpload(@Body() body: ImageUploadDto) {
    return this.service.requestImageUpload(body.mimeType);
  }

  /**
   * Resumen mensual del mes anterior: si ya salió, cuándo lo intentará la
   * tarea automática (días 2 a 5 a las 9:00) y el historial de envíos.
   */
  @Get('digest')
  digestOverview(): Promise<ProductUpdatesDigestOverviewDto> {
    return this.digest.overview();
  }

  /** El correo del resumen de un mes (`?month=AAAA-MM`; por defecto, el anterior). */
  @Get('digest/preview')
  digestPreview(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Query('month') month?: string,
  ): Promise<ProductUpdatesDigestPreviewDto> {
    return this.digest.preview(admin.sub, month || undefined);
  }

  /** A quién llegaría ahora y quién queda fuera (y por qué), sin enviar nada. */
  @Get('digest/audience')
  digestAudience(@Query('month') month?: string): Promise<ProductUpdatesDigestAudienceDto> {
    return this.digest.audience(month || undefined);
  }

  /** CSV completo de quién queda fuera del resumen de un mes (la pantalla enseña 1.000). */
  @AdminAuditRead('admin.product_update.audience_exported')
  @Get('digest/audience/csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="resumen-novedades-fuera.csv"')
  digestAudienceCsv(@Query('month') month?: string): Promise<string> {
    return this.digest.audienceCsv(month || undefined);
  }

  /** «Enviarme una prueba»: el resumen de un mes, con todas sus novedades, a quien lo pide. */
  @Post('digest/test')
  @RequireSuperadmin()
  @AdminAudit('admin.product_update.digest_test_sent', undefined, { result: true })
  @HttpCode(HttpStatus.OK)
  digestTest(
    @Body() body: DigestMonthDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<ProductUpdatesDigestTestResultDto> {
    return this.digest.sendTest(admin.sub, body.month);
  }

  /**
   * Envía ya el resumen mensual del mes anterior (a quien aún no lo tenga):
   * por si el envío automático no salió.
   */
  @Post('digest/send')
  @RequireSuperadmin()
  @AdminAudit('admin.product_update.digest_sent', undefined, { result: true })
  @HttpCode(HttpStatus.OK)
  sendDigest(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<ProductUpdatesDigestResultDto> {
    return this.digest.sendMonthly(new Date(), { trigger: 'manual', superAdminId: admin.sub });
  }

  /** Cifras de una novedad: lectores, clics, pruebas y extras contratados. */
  @Get(':id/stats')
  stats(@Param('id', new ParseUUIDPipe()) id: string): Promise<ProductUpdateStatsDto> {
    return this.service.stats(id);
  }

  @Post()
  @RequireSuperadmin()
  @AdminAudit('admin.product_update.created', 'ProductUpdate')
  create(
    @Body() body: UpsertProductUpdateDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<AdminProductUpdateDto> {
    return this.service.create(body, admin.sub);
  }

  @Put(':id')
  @RequireSuperadmin()
  @AdminAudit('admin.product_update.updated', 'ProductUpdate')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpsertProductUpdateDto,
  ): Promise<AdminProductUpdateDto> {
    return this.service.update(id, body);
  }

  @Delete(':id')
  @RequireSuperadmin()
  @AdminAudit('admin.product_update.deleted', 'ProductUpdate')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.service.remove(id);
  }
}
