import { Controller, Get, ParseUUIDPipe, Query } from '@nestjs/common';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';

import { SupportAccessService } from './support-access.service';

import type { SupportAccessListDto } from '@storageos/shared';

/** «Accesos del soporte» (Configuración): cuándo entró TrasterOS en la cuenta. */
@Controller('settings/support-access')
export class SupportAccessController {
  constructor(private readonly access: SupportAccessService) {}

  @RequirePermission('settings:manage')
  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('cursor', new ParseUUIDPipe({ optional: true })) cursor?: string,
  ): Promise<SupportAccessListDto> {
    return this.access.list(user.tenantId, cursor);
  }
}
