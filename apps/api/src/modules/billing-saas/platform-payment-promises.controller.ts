import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  CreatePaymentPromiseSchema,
  type AdminPaymentPromiseDto,
  type AdminPaymentPromisesDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { CurrentSuperAdmin } from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { PlatformPaymentPromisesService } from './platform-payment-promises.service';

class CreatePaymentPromiseDto extends createZodDto(CreatePaymentPromiseSchema) {}

/**
 * Promesa de pago de un tenant («no reclamar hasta el día X»). Leer: también
 * soporte; crear y quitar: superadmin (quedan en el registro de acciones).
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/tenants/:tenantId/payment-promise')
export class PlatformPaymentPromisesController {
  constructor(private readonly promises: PlatformPaymentPromisesService) {}

  @Get()
  list(@Param('tenantId', new ParseUUIDPipe()) tenantId: string): Promise<AdminPaymentPromisesDto> {
    return this.promises.list(tenantId);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.billing.payment_promise_set', 'tenant', { values: true })
  @Put()
  set(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() body: CreatePaymentPromiseDto,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<AdminPaymentPromiseDto> {
    return this.promises.create(tenantId, body, superAdminId);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.billing.payment_promise_removed', 'tenant')
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<void> {
    await this.promises.remove(tenantId, superAdminId);
  }
}
