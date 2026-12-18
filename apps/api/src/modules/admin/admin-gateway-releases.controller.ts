import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { type GatewayReleaseDto, PublishGatewayReleaseSchema } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { GatewayReleasesService } from '../access/gateway/gateway-releases.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

class PublishGatewayReleaseDto extends createZodDto(PublishGatewayReleaseSchema) {}

/** Versiones del programa del gateway. Las ve soporte; las publica el superadmin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/gateway-releases')
export class AdminGatewayReleasesController {
  constructor(private readonly releases: GatewayReleasesService) {}

  @Get()
  list(): Promise<GatewayReleaseDto[]> {
    return this.releases.list();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway_release.published', 'GatewayRelease')
  @Post(':id/publish')
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: PublishGatewayReleaseDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<GatewayReleaseDto> {
    return this.releases.publish(id, input.channel, admin.sub);
  }
}
