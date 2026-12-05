import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  PriceChangePreviewSchema,
  SchedulePriceChangeSchema,
  type PriceChangeDetailDto,
  type PriceChangeDto,
  type PriceChangePreviewDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminGuard } from '../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { CatalogPriceChangesService } from './catalog-price-changes.service';

class PriceChangePreviewDtoIn extends createZodDto(PriceChangePreviewSchema) {}
class SchedulePriceChangeDto extends createZodDto(SchedulePriceChangeSchema) {}

/**
 * Cambios de precio del catálogo para quien ya tiene el plan o el extra, con
 * fecha de entrada en vigor y aviso. Ver `CatalogPriceChangesService`. Leer:
 * también el rol soporte; programar, anular y reintentar: solo superadmin.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/catalog/price-changes')
export class CatalogPriceChangesController {
  constructor(private readonly changes: CatalogPriceChangesService) {}

  @Get()
  list(@Query('kind') kind?: string, @Query('itemId') itemId?: string): Promise<PriceChangeDto[]> {
    if (kind && kind !== 'plan' && kind !== 'addon' && kind !== 'sepa_tiers') {
      throw new BadRequestException({ code: 'invalid_kind', message: 'Tipo no válido' });
    }
    if (itemId && !/^[0-9a-f-]{36}$/i.test(itemId)) {
      throw new BadRequestException({ code: 'invalid_id', message: 'Identificador no válido' });
    }
    return this.changes.list(kind as 'plan' | 'addon' | 'sepa_tiers' | undefined, itemId);
  }

  /** A quién afectaría llevar el precio de hoy del catálogo a los actuales. */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() input: PriceChangePreviewDtoIn): Promise<PriceChangePreviewDto> {
    return this.changes.preview(input.kind, input.itemId);
  }

  @RequireSuperadmin()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  schedule(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: SchedulePriceChangeDto,
  ): Promise<PriceChangeDto> {
    return this.changes.schedule(input, admin.sub);
  }

  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<PriceChangeDetailDto> {
    return this.changes.detail(id);
  }

  @RequireSuperadmin()
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PriceChangeDto> {
    return this.changes.cancel(id, admin.sub);
  }

  @RequireSuperadmin()
  @Post(':id/stripe-retry')
  @HttpCode(HttpStatus.OK)
  retryStripe(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PriceChangeDetailDto> {
    return this.changes.retryStripe(id, admin.sub);
  }
}
