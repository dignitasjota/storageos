import { Controller, Get } from '@nestjs/common';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';

import { SaasAddonsService } from './saas-addons.service';
import { SepaMandateTiersService } from './sepa-mandate-tiers.service';

import type { SepaMandateTierStatusDto, TenantBillingStatusDto } from '@storageos/shared';

/**
 * Estado de cuenta del tenant (pagos pendientes). SIN `@RequirePermission`: lo
 * consulta cualquier usuario autenticado del tenant para pintar el banner de
 * «pago pendiente» en el panel (el `JwtAuthGuard` global ya exige sesión).
 */
@Controller('settings/billing-status')
export class BillingStatusController {
  constructor(
    private readonly addons: SaasAddonsService,
    private readonly sepaTiers: SepaMandateTiersService,
  ) {}

  @Get()
  status(@CurrentUser() user: AuthenticatedUser): Promise<TenantBillingStatusDto> {
    return this.addons.billingStatus(user.tenantId);
  }

  /**
   * Clientes domiciliados y tramo de la domiciliación SEPA (la línea discreta
   * de Remesas SEPA): lo ve quien ve los cobros. `null` si no tiene SEPA.
   */
  @Get('sepa-tier')
  @RequirePermission('payments:read')
  async sepaTier(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ status: SepaMandateTierStatusDto | null }> {
    return { status: await this.sepaTiers.status(user.tenantId) };
  }
}
