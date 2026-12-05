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
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AssignSubscriptionCouponSchema,
  type SubscriptionCouponPreviewDto,
  type TenantSubscriptionDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminGuard } from '../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';

import { BillingSaasService } from './billing-saas.service';
import { PlatformCouponsService } from './platform-coupons.service';

import type { Request } from 'express';

class AssignSubscriptionCouponDto extends createZodDto(AssignSubscriptionCouponSchema) {}

/**
 * Cupón asignado a la suscripción de un tenant (decisión 4): el super admin
 * se lo asigna o se lo quita desde el estado de cuenta.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/tenants')
export class AdminSubscriptionCouponController {
  constructor(
    private readonly billing: BillingSaasService,
    private readonly coupons: PlatformCouponsService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  /**
   * Lo que pagaría con ese cupón en su próxima cuota (sin asignarlo): para el
   * diálogo «Asignar cupón». 400 con el motivo si no lo puede canjear.
   */
  @Get(':id/subscription-coupon/preview')
  preview(
    @Param('id', new ParseUUIDPipe()) tenantId: string,
    @Query('code') code: string | undefined,
  ): Promise<SubscriptionCouponPreviewDto> {
    const trimmed = (code ?? '').trim();
    if (trimmed.length < 2 || trimmed.length > 60) {
      throw new BadRequestException({
        code: 'coupon_invalid',
        message: 'Escribe el código del cupón.',
      });
    }
    return this.coupons.previewForTenant(tenantId, trimmed);
  }

  @RequireSuperadmin()
  @Post(':id/subscription-coupon')
  @HttpCode(HttpStatus.OK)
  async assign(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) tenantId: string,
    @Body() input: AssignSubscriptionCouponDto,
    @Req() req: Request,
  ): Promise<TenantSubscriptionDto> {
    const before = (await this.billing.getCurrentSubscription(tenantId)).coupon?.code ?? null;
    const result = await this.billing.applyCouponToSubscription({
      tenantId,
      code: input.code,
      source: 'admin',
    });
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.coupon_assigned',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: {
        code: result.coupon?.code ?? input.code,
        ...(before && before !== result.coupon?.code ? { replaced: before } : {}),
      },
    });
    return result;
  }

  /** Quita el cupón asignado (deja de descontar desde la próxima cuota). */
  @RequireSuperadmin()
  @Delete(':id/subscription-coupon')
  @HttpCode(HttpStatus.OK)
  async remove(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) tenantId: string,
    @Req() req: Request,
  ): Promise<{ removed: boolean; code: string | null }> {
    const result = await this.coupons.removeFromTenant(tenantId);
    if (result.removed) {
      await this.audit.record({
        superAdminId: admin.sub,
        action: 'admin.tenant.coupon_removed',
        targetType: 'tenant',
        targetId: tenantId,
        targetTenantId: tenantId,
        ipAddress: req.ip ?? null,
        userAgent: req.header('user-agent') ?? null,
        changes: { code: result.code },
      });
    }
    return result;
  }
}
