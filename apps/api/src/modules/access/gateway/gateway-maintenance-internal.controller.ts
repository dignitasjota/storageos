import { Controller, Get, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { Public } from '../../../common/decorators/public.decorator';
import { isInternalHttpRequest } from '../../../common/http/internal-request';
import { RecoveryModeGuard } from '../../../common/recovery/recovery-mode.guard';

import { GatewayMaintenanceService } from './gateway-maintenance.service';

import type { GatewayMaintenanceHubPeerDto } from '@storageos/shared';
import type { Request } from 'express';

/**
 * Lo pide el concentrador WireGuard (`wg-hub`) cada minuto para rehacer sus peers: así
 * una sesión abierta o cerrada se aplica aunque se perdiera el aviso directo. Solo con
 * `INTERNAL_API_TOKEN`.
 */
@Public()
@UseGuards(RecoveryModeGuard)
@Controller('internal/gateway-maintenance')
export class GatewayMaintenanceInternalController {
  constructor(
    private readonly maintenance: GatewayMaintenanceService,
    private readonly config: ConfigService,
  ) {}

  @Get('peers')
  peers(@Req() req: Request): Promise<GatewayMaintenanceHubPeerDto[]> {
    if (!isInternalHttpRequest(req, this.config.get<string>('INTERNAL_API_TOKEN'))) {
      throw new UnauthorizedException({ code: 'unauthorized', message: 'No autorizado' });
    }
    return this.maintenance.hubPeers();
  }
}
