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
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreatePlatformCouponSchema,
  type PlatformCouponDto,
  type PlatformCouponRedemptionsDto,
  type PlatformCouponTenantsDto,
  UpdatePlatformCouponSchema,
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

import { PlatformCouponsService } from './platform-coupons.service';

import type { Request } from 'express';

class CreatePlatformCouponDto extends createZodDto(CreatePlatformCouponSchema) {}
class UpdatePlatformCouponDto extends createZodDto(UpdatePlatformCouponSchema) {}

/**
 * Gestión de cupones de plataforma (super admin). Un cupón se asigna a la
 * suscripción del tenant y descuenta la cuota del plan por cualquier vía de
 * cobro (Stripe, remesa SEPA, Redsys, pago a mano).
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/coupons')
export class PlatformCouponsController {
  constructor(
    private readonly coupons: PlatformCouponsService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  @Get()
  async list(): Promise<PlatformCouponDto[]> {
    return this.coupons.list();
  }

  @RequireSuperadmin()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() input: CreatePlatformCouponDto,
    @Req() req: Request,
  ): Promise<PlatformCouponDto> {
    const coupon = await this.coupons.create(input);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.coupon.created',
      targetType: 'platform_coupon',
      targetId: coupon.id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: {
        code: coupon.code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
        maxUses: coupon.maxUses,
      },
    });
    return coupon;
  }

  @RequireSuperadmin()
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() input: UpdatePlatformCouponDto,
    @Req() req: Request,
  ): Promise<PlatformCouponDto> {
    const before = (await this.coupons.list()).find((c) => c.id === id);
    const coupon = await this.coupons.update(id, input);
    // Solo lo que ha cambiado, con su valor anterior.
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (before) {
      for (const key of Object.keys(input) as (keyof typeof input)[]) {
        const from = before[key as keyof PlatformCouponDto];
        const to = coupon[key as keyof PlatformCouponDto];
        if (JSON.stringify(from) !== JSON.stringify(to)) changes[key] = { from, to };
      }
    }
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.coupon.updated',
      targetType: 'platform_coupon',
      targetId: coupon.id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: { code: coupon.code, ...changes },
    });
    return coupon;
  }

  /** Vuelve a crear el cupón en Stripe (tras cambiar los planes, sus Price o el IVA). */
  @RequireSuperadmin()
  @Post(':id/stripe-resync')
  @HttpCode(HttpStatus.OK)
  async resyncStripe(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<PlatformCouponDto> {
    const coupon = await this.coupons.resyncStripe(id);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.coupon.stripe_resynced',
      targetType: 'platform_coupon',
      targetId: coupon.id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: { code: coupon.code, stripeReady: coupon.stripeReady },
    });
    return coupon;
  }

  /** Tenants que lo tienen asignado ahora y lo que les descuenta al mes. */
  @Get(':id/tenants')
  tenants(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformCouponTenantsDto> {
    return this.coupons.tenantsOf(id);
  }

  @Get(':id/redemptions')
  redemptions(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformCouponRedemptionsDto> {
    return this.coupons.redemptions(id);
  }

  /** Borra un cupón que no se ha usado nunca. */
  @RequireSuperadmin()
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    const removed = await this.coupons.remove(id);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.coupon.deleted',
      targetType: 'platform_coupon',
      targetId: id,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      changes: { code: removed.code },
    });
  }
}
