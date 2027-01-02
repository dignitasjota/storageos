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
  UseGuards,
} from '@nestjs/common';
import {
  type GatewayMaintenanceOpenResultDto,
  type GatewayMaintenanceOverviewDto,
  type MaintenanceSshKeyDto,
  OpenGatewayMaintenanceSchema,
  SetMaintenanceSshKeySchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { GatewayMaintenanceService } from '../access/gateway/gateway-maintenance.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGatewayMaintenanceService } from './admin-gateway-maintenance.service';
import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SuperAdminTwoFactorService } from './super-admin-two-factor.service';

class OpenGatewayMaintenanceDto extends createZodDto(OpenGatewayMaintenanceSchema) {}
class SetMaintenanceSshKeyDto extends createZodDto(SetMaintenanceSshKeySchema) {}

/**
 * Mantenimiento a distancia de un gateway. Lo ve soporte; abrir y cerrar, solo el
 * superadmin. La clave SSH es la de cada uno.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class AdminGatewayMaintenanceController {
  constructor(
    private readonly panel: AdminGatewayMaintenanceService,
    private readonly maintenance: GatewayMaintenanceService,
    private readonly twoFactor: SuperAdminTwoFactorService,
  ) {}

  @Get('gateway-maintenance/ssh-key')
  sshKey(@CurrentSuperAdmin('sub') superAdminId: string): Promise<MaintenanceSshKeyDto> {
    return this.panel.sshKey(superAdminId);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway_maintenance.ssh_key_set', 'SuperAdmin')
  @Put('gateway-maintenance/ssh-key')
  async setSshKey(
    @CurrentSuperAdmin('sub') superAdminId: string,
    @Body() input: SetMaintenanceSshKeyDto,
  ): Promise<MaintenanceSshKeyDto> {
    // Quitarla no da acceso a nada: solo se confirma al poner una.
    if (input.sshPublicKey) {
      await this.twoFactor.assertStepUp(superAdminId, input.passwordOrCode);
    }
    return this.panel.setSshKey(superAdminId, input.sshPublicKey);
  }

  @Get('tenants/:tenantId/gateways/:id/maintenance')
  overview(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<GatewayMaintenanceOverviewDto> {
    return this.maintenance.overview(tenantId, id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway_maintenance.opened', 'Gateway', { values: true })
  @Post('tenants/:tenantId/gateways/:id/maintenance')
  async open(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentSuperAdmin('sub') superAdminId: string,
    @Body() input: OpenGatewayMaintenanceDto,
  ): Promise<GatewayMaintenanceOpenResultDto> {
    await this.twoFactor.assertStepUp(superAdminId, input.passwordOrCode);
    return this.panel.open(tenantId, id, superAdminId, input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway_maintenance.closed', 'Gateway')
  @Post('tenants/:tenantId/gateways/:id/maintenance/:sessionId/close')
  @HttpCode(HttpStatus.NO_CONTENT)
  close(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ): Promise<void> {
    return this.maintenance.close(tenantId, id, sessionId);
  }
}
