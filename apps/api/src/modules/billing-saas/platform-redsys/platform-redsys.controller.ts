import {
  Body,
  Controller,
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
  VERSION_NEUTRAL,
} from '@nestjs/common';
import {
  PlatformRedsysOrdersQuerySchema,
  RedsysRefundSchema,
  ResolveRedsysChargeSchema,
  TestRedsysSettingsSchema,
  UpdatePlatformRedsysCardNoticesSchema,
  UpdateRedsysSettingsSchema,
  type PlatformRedsysActivityDto,
  type PlatformRedsysCardNoticesDto,
  type PlatformRedsysCardNoticesRunDto,
  type PlatformRedsysOrdersPageDto,
  type RedsysSettingsDto,
  type RedsysTestResultDto,
  type TenantSubscriptionPaymentDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../../common/decorators/public.decorator';
import { ThrottleWebhook } from '../../../common/decorators/throttle-presets';
import { assertNotRecovering } from '../../../common/recovery/recovery-mode';
import { AdminAudit } from '../../admin/admin-audit.decorator';
import { AdminGuard } from '../../admin/admin.guard';
import {
  CurrentSuperAdmin,
  type AuthenticatedSuperAdmin,
} from '../../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../../admin/super-admin-audit.service';
import { BillingSaasService } from '../billing-saas.service';

import { PlatformRedsysActivityService } from './platform-redsys-activity.service';
import { PlatformRedsysCardNoticesService } from './platform-redsys-card-notices.service';
import { PlatformRedsysService } from './platform-redsys.service';

import type { Request } from 'express';

class UpdatePlatformRedsysSettingsDto extends createZodDto(UpdateRedsysSettingsSchema) {}
class ResolveRedsysChargeDto extends createZodDto(ResolveRedsysChargeSchema) {}
class RedsysRefundDto extends createZodDto(RedsysRefundSchema) {}
class TestPlatformRedsysDto extends createZodDto(TestRedsysSettingsSchema) {}
class PlatformRedsysOrdersQueryDto extends createZodDto(PlatformRedsysOrdersQuerySchema) {}
class UpdateCardNoticesDto extends createZodDto(UpdatePlatformRedsysCardNoticesSchema) {}

function meta(req: Request) {
  return { ipAddress: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
}

/** TPV virtual (Redsys) de la plataforma. Solo super admin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-redsys')
export class PlatformRedsysController {
  constructor(
    private readonly redsys: PlatformRedsysService,
    private readonly activityService: PlatformRedsysActivityService,
    private readonly cardNotices: PlatformRedsysCardNoticesService,
    private readonly billing: BillingSaasService,
    private readonly superAdminAudit: SuperAdminAuditService,
  ) {}

  @Get('settings')
  getSettings(): Promise<RedsysSettingsDto> {
    return this.redsys.getSettings();
  }

  /** Guarda el TPV (el registro lleva qué cambió, sin la clave). */
  @RequireSuperadmin()
  @Put('settings')
  updateSettings(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdatePlatformRedsysSettingsDto,
    @Req() req: Request,
  ): Promise<RedsysSettingsDto> {
    return this.redsys.updateSettings(body, { superAdminId: admin.sub, ...meta(req) });
  }

  /**
   * «Probar TPV»: comprueba el comercio, el terminal y la clave con Redsys sin
   * cobrar nada (lo escrito en el formulario o, lo que no venga, lo guardado).
   */
  @RequireSuperadmin()
  @Post('test')
  @HttpCode(HttpStatus.OK)
  test(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: TestPlatformRedsysDto,
    @Req() req: Request,
  ): Promise<RedsysTestResultDto> {
    return this.redsys.testTpv(body, { superAdminId: admin.sub, ...meta(req) });
  }

  /** Actividad del TPV: cobro automático, lo pendiente, rechazos y último aviso del banco. */
  @Get('activity')
  activity(): Promise<PlatformRedsysActivityDto> {
    return this.activityService.activity();
  }

  /** Pedidos del TPV con filtros, por páginas. */
  @Get('orders')
  orders(@Query() query: PlatformRedsysOrdersQueryDto): Promise<PlatformRedsysOrdersPageDto> {
    return this.activityService.orders(query);
  }

  /** Avisos al tenant del cobro automático (primer rechazo y caducidad de la tarjeta). */
  @Get('card-notices')
  cardNoticesSettings(): Promise<PlatformRedsysCardNoticesDto> {
    return this.cardNotices.getSettings();
  }

  @RequireSuperadmin()
  @Put('card-notices')
  async updateCardNotices(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdateCardNoticesDto,
    @Req() req: Request,
  ): Promise<PlatformRedsysCardNoticesDto> {
    const res = await this.cardNotices.setEnabled(body.enabled);
    await this.superAdminAudit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_redsys.card_notices_updated',
      targetType: 'platform_redsys_settings',
      changes: { enabled: body.enabled },
      ...meta(req),
    });
    return res;
  }

  /** Comprueba ya las tarjetas que caducan (lo hace también la tarea diaria). */
  @AdminAudit('admin.platform_redsys.card_notices_run', undefined, { result: true })
  @RequireSuperadmin()
  @Post('card-notices/run')
  @HttpCode(HttpStatus.OK)
  runCardNotices(): Promise<PlatformRedsysCardNoticesRunDto> {
    assertNotRecovering();
    return this.cardNotices.runExpiryNotices();
  }

  /**
   * Cobro automático sin respuesta del banco: «Se cobró» (registra el pago con
   * su pedido) o «No se cobró» (fallido, listo para el reintento).
   */
  @RequireSuperadmin()
  @Post('orders/:order/resolve')
  @HttpCode(HttpStatus.OK)
  resolveCharge(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('order') order: string,
    @Body() body: ResolveRedsysChargeDto,
    @Req() req: Request,
  ): Promise<{ order: string; status: string; paymentId: string | null }> {
    return this.redsys.resolveCharge(order, body.charged, {
      superAdminId: admin.sub,
      ...meta(req),
    });
  }

  /**
   * Registra la devolución (o el contracargo) de un pago de la suscripción
   * hecho por el TPV: el banco no avisa a la aplicación.
   */
  @RequireSuperadmin()
  @Post('tenants/:tenantId/payments/:paymentId/refund')
  @HttpCode(HttpStatus.OK)
  async refund(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Param('paymentId', new ParseUUIDPipe()) paymentId: string,
    @Body() body: RedsysRefundDto,
    @Req() req: Request,
  ): Promise<TenantSubscriptionPaymentDto> {
    const res = await this.billing.recordGatewayRefund({
      tenantId,
      paymentId,
      amount: body.amount,
      reason: body.reason,
    });
    await this.superAdminAudit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.saas_payment_refunded',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: { paymentId, amount: body.amount ?? null, reason: body.reason },
      ...meta(req),
    });
    return res;
  }
}

/**
 * Aviso servidor a servidor de Redsys para los pagos de suscripción (el de los
 * tenants es `/webhooks/redsys`). Cuerpo crudo (middleware de `/webhooks/redsys`
 * en `main.ts`): urlencoded en Redsys, JSON en los tests.
 */
@Public()
// Redsys avisa en ráfagas (fin de mes): límite propio, no el general.
@ThrottleWebhook()
@Controller({ path: 'webhooks/redsys/platform', version: VERSION_NEUTRAL })
export class PlatformRedsysWebhookController {
  constructor(private readonly redsys: PlatformRedsysService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async handle(@Req() req: Request): Promise<{ received: true }> {
    const body = req.body as Buffer | Record<string, unknown>;
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    let fields: { Ds_MerchantParameters?: string | undefined; Ds_Signature?: string | undefined };
    if (Buffer.isBuffer(body)) {
      const text = body.toString('utf8');
      if ((req.headers['content-type'] ?? '').includes('application/json')) {
        // Un cuerpo ilegible no es un aviso de Redsys: se ignora (antes daba 500).
        let json: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
        } catch {
          json = {};
        }
        fields = {
          Ds_MerchantParameters: str(json['Ds_MerchantParameters']),
          Ds_Signature: str(json['Ds_Signature']),
        };
      } else {
        const params = new URLSearchParams(text);
        fields = {
          Ds_MerchantParameters: params.get('Ds_MerchantParameters') ?? undefined,
          Ds_Signature: params.get('Ds_Signature') ?? undefined,
        };
      }
    } else {
      const b = body ?? {};
      fields = {
        Ds_MerchantParameters: str(b['Ds_MerchantParameters']),
        Ds_Signature: str(b['Ds_Signature']),
      };
    }
    await this.redsys.handleNotification(fields);
    return { received: true };
  }
}
