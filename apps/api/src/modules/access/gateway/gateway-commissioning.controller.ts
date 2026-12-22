import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  CommissioningStepKeyEnum,
  type CommissioningDto,
  StartCommissioningSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';

import { GatewayCommissioningService } from './gateway-commissioning.service';

import type { RequestMeta } from '../../auth/auth.service';
import type { Request } from 'express';

class StartCommissioningDto extends createZodDto(StartCommissioningSchema) {}

function meta(req: Request): RequestMeta {
  const userAgent = req.header('user-agent');
  return { ...(req.ip ? { ipAddress: req.ip } : {}), ...(userAgent ? { userAgent } : {}) };
}

/** Asistente «Poner en marcha un centro»: pasos guiados con estado en vivo. */
@RequireFeature('access_control')
@Controller('access/gateways/:id/commissioning')
export class GatewayCommissioningController {
  constructor(private readonly commissioning: GatewayCommissioningService) {}

  @RequirePermission('access:read')
  @Get()
  get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CommissioningDto> {
    return this.commissioning.get(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('access:manage')
  @Post('start')
  @HttpCode(HttpStatus.OK)
  start(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: StartCommissioningDto,
  ): Promise<CommissioningDto> {
    return this.commissioning.start(user.tenantId, id, body.deviceId, user.facilityScope ?? null);
  }

  /** «Lanzar» o «Reintentar» un paso. */
  @RequirePermission('access:manage')
  @Post('steps/:step/run')
  @HttpCode(HttpStatus.OK)
  runStep(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('step') step: string,
    @Req() req: Request,
  ): Promise<CommissioningDto> {
    const key = CommissioningStepKeyEnum.parse(step);
    return this.commissioning.runStep(user.tenantId, id, key, user.facilityScope ?? null, {
      userId: user.sub,
      meta: meta(req),
    });
  }

  @RequirePermission('access:manage')
  @Post('confirm-entry')
  @HttpCode(HttpStatus.OK)
  confirmEntry(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CommissioningDto> {
    return this.commissioning.confirmEntry(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('access:manage')
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  complete(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CommissioningDto> {
    return this.commissioning.complete(user.tenantId, id, user.facilityScope ?? null);
  }
}
