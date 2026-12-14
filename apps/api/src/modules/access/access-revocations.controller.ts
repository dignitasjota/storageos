import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { type PendingAccessRevocationDto, ResolvePendingRevocationSchema } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';

import { AccessRevocationsService } from './access-revocations.service';

import type { Request } from 'express';

class ResolvePendingRevocationDto extends createZodDto(ResolvePendingRevocationSchema) {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sin `@RequireFeature`: el bloqueo del realquiler sigue aunque el negocio deje
 * de tener el control de accesos, así que también tiene que poder resolverlo.
 */
@Controller('access/pending-revocations')
export class AccessRevocationsController {
  constructor(private readonly revocations: AccessRevocationsService) {}

  @RequirePermission('access:read')
  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('unitId') unitId?: string,
    @Query('facilityId') facilityId?: string,
  ): Promise<PendingAccessRevocationDto[]> {
    return this.revocations.list(
      user.tenantId,
      {
        unitId: unitId && UUID.test(unitId) ? unitId : undefined,
        facilityId: facilityId && UUID.test(facilityId) ? facilityId : undefined,
      },
      user.facilityScope ?? null,
    );
  }

  @RequirePermission('access:manage')
  @Post(':syncId/retry')
  @HttpCode(HttpStatus.OK)
  retry(
    @CurrentUser() user: AuthenticatedUser,
    @Param('syncId', new ParseUUIDPipe()) syncId: string,
  ): Promise<{ removed: boolean }> {
    return this.revocations.retry(user.tenantId, syncId, user.facilityScope ?? null);
  }

  @RequirePermission('access:manage')
  @Post(':syncId/resolve')
  @HttpCode(HttpStatus.NO_CONTENT)
  resolve(
    @CurrentUser() user: AuthenticatedUser,
    @Param('syncId', new ParseUUIDPipe()) syncId: string,
    @Body() body: ResolvePendingRevocationDto,
    @Req() req: Request,
  ): Promise<void> {
    const userAgent = req.header('user-agent');
    return this.revocations.resolve({
      tenantId: user.tenantId,
      userId: user.sub,
      syncId,
      reason: body.reason,
      facilityScope: user.facilityScope ?? null,
      meta: { ...(req.ip ? { ipAddress: req.ip } : {}), ...(userAgent ? { userAgent } : {}) },
    });
  }
}
