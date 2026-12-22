import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  type GatewayReleaseDto,
  PublishGatewayReleaseSchema,
  SetGatewayRolloutSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { GatewayReleasesService } from '../access/gateway/gateway-releases.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

class PublishGatewayReleaseDto extends createZodDto(PublishGatewayReleaseSchema) {}
class SetGatewayRolloutDto extends createZodDto(SetGatewayRolloutSchema) {}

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
    return this.releases.publish(id, input.channel, admin.sub, input.rolloutPercent);
  }

  /** Sube (o baja) el porcentaje de gateways a los que se ofrece. */
  @RequireSuperadmin()
  @AdminAudit('admin.gateway_release.rollout_changed', 'GatewayRelease')
  @Post(':id/rollout')
  @HttpCode(HttpStatus.OK)
  rollout(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SetGatewayRolloutDto,
  ): Promise<GatewayReleaseDto> {
    return this.releases.setRollout(id, input.percent);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway_release.paused', 'GatewayRelease')
  @Post(':id/pause')
  @HttpCode(HttpStatus.OK)
  pause(@Param('id', ParseUUIDPipe) id: string): Promise<GatewayReleaseDto> {
    return this.releases.pause(id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway_release.resumed', 'GatewayRelease')
  @Post(':id/resume')
  @HttpCode(HttpStatus.OK)
  resume(@Param('id', ParseUUIDPipe) id: string): Promise<GatewayReleaseDto> {
    return this.releases.resume(id);
  }
}
