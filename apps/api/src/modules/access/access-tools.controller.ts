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
import {
  type AccessCodeDoorDto,
  type AccessCredentialDto,
  type AccessCredentialWithSecretDto,
  type AccessCutPendingDto,
  type AccessGatewayDto,
  type CustomerAccessSummaryDto,
  CreateTemporaryAccessSchema,
  RemoveUnknownRefSchema,
  SuspendCustomerAccessSchema,
  TestDeviceConnectionSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { resolveFacilityFilter } from '../../common/facility-scope';

import { AccessCredentialsService } from './access-credentials.service';
import { AccessDebtCutsService } from './access-debt-cuts.service';
import { AccessDevicesService } from './access-devices.service';
import { AccessIntegrationsService } from './access-integrations.service';
import { GatewayCodesService } from './gateway/gateway-codes.service';
import { GatewayInventoryService } from './gateway/gateway-inventory.service';
import { GatewaySupportService } from './gateway/gateway-support.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Request } from 'express';

class CreateTemporaryAccessDto extends createZodDto(CreateTemporaryAccessSchema) {}
class SuspendCustomerAccessDto extends createZodDto(SuspendCustomerAccessSchema) {}
class RemoveUnknownRefDto extends createZodDto(RemoveUnknownRefSchema) {}
class TestDeviceConnectionDto extends createZodDto(TestDeviceConnectionSchema) {}

function meta(req: Request): RequestMeta {
  const userAgent = req.header('user-agent');
  return { ...(req.ip ? { ipAddress: req.ip } : {}), ...(userAgent ? { userAgent } : {}) };
}

/** Lo que cruza inquilinos, puertas y gateways. */
@RequireFeature('access_control')
@Controller('access')
export class AccessToolsController {
  constructor(
    private readonly credentials: AccessCredentialsService,
    private readonly devices: AccessDevicesService,
    private readonly integrations: AccessIntegrationsService,
    private readonly codes: GatewayCodesService,
    private readonly inventory: GatewayInventoryService,
    private readonly support: GatewaySupportService,
    private readonly debtCuts: AccessDebtCutsService,
  ) {}

  @RequirePermission('access:manage')
  @Get('debt-cuts')
  debtCutsPending(
    @CurrentUser() user: AuthenticatedUser,
    @Query('facilityId') facilityId?: string,
  ): Promise<AccessCutPendingDto> {
    return this.debtCuts.pending(
      user.tenantId,
      user.facilityScope ?? null,
      facilityId || undefined,
    );
  }

  @RequirePermission('access:manage')
  @Post('debt-cuts/cut-all')
  @HttpCode(HttpStatus.OK)
  debtCutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
    @Query('facilityId') facilityId?: string,
  ): Promise<{ customers: number; suspended: number; failed: number }> {
    return this.debtCuts.cutAll({
      tenantId: user.tenantId,
      userId: user.sub,
      facilityScope: user.facilityScope ?? null,
      ...(facilityId ? { facilityId } : {}),
      meta: meta(req),
    });
  }

  @RequirePermission('access:manage')
  @Post('debt-cuts/:customerId/cut')
  @HttpCode(HttpStatus.OK)
  debtCut(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Req() req: Request,
  ): Promise<{ suspended: number }> {
    return this.debtCuts.cut({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId,
      facilityScope: user.facilityScope ?? null,
      meta: meta(req),
    });
  }

  @RequirePermission('access:manage')
  @Post('debt-cuts/:customerId/skip')
  @HttpCode(HttpStatus.NO_CONTENT)
  debtCutSkip(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Req() req: Request,
  ): Promise<void> {
    return this.debtCuts.skip({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId,
      facilityScope: user.facilityScope ?? null,
      meta: meta(req),
    });
  }

  @RequirePermission('access:read')
  @Get('customers/:customerId')
  summary(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
  ): Promise<CustomerAccessSummaryDto> {
    return this.credentials.customerSummary(user.tenantId, customerId, user.facilityScope ?? null);
  }

  @RequirePermission('access:manage')
  @Post('customers/:customerId/suspend')
  @HttpCode(HttpStatus.OK)
  suspendAll(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Body() body: SuspendCustomerAccessDto,
    @Req() req: Request,
  ): Promise<{ changed: number }> {
    return this.credentials.suspendAllForCustomer({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId,
      reason: body.reason,
      facilityScope: user.facilityScope ?? null,
      meta: meta(req),
    });
  }

  @RequirePermission('access:manage')
  @Post('customers/:customerId/resume')
  @HttpCode(HttpStatus.OK)
  resumeAll(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
    @Req() req: Request,
  ): Promise<{ changed: number }> {
    return this.credentials.resumeAllForCustomer({
      tenantId: user.tenantId,
      userId: user.sub,
      customerId,
      facilityScope: user.facilityScope ?? null,
      meta: meta(req),
    });
  }

  @RequirePermission('access:manage')
  @Post('customers/:customerId/resend')
  @HttpCode(HttpStatus.OK)
  resend(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', new ParseUUIDPipe()) customerId: string,
  ): Promise<{ sentTo: string }> {
    return this.integrations.resendCode(user.tenantId, customerId, user.facilityScope ?? null);
  }

  @RequirePermission('access:read')
  @Get('temporary')
  temporary(
    @CurrentUser() user: AuthenticatedUser,
    @Query('facilityId') facilityId?: string,
  ): Promise<AccessCredentialDto[]> {
    return this.credentials.listTemporary(user.tenantId, user.facilityScope ?? null, facilityId);
  }

  @RequirePermission('access:manage')
  @Post('temporary')
  createTemporary(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CreateTemporaryAccessDto,
    @Req() req: Request,
  ): Promise<AccessCredentialWithSecretDto> {
    return this.credentials.createTemporary({
      tenantId: user.tenantId,
      userId: user.sub,
      input: body,
      facilityScope: user.facilityScope ?? null,
      meta: meta(req),
    });
  }

  /** El gateway de cada local: si tiene conexión y qué códigos no han llegado. */
  @RequirePermission('access:read')
  @Get('gateways')
  async gateways(
    @CurrentUser() user: AuthenticatedUser,
    @Query('facilityId') facilityId?: string,
  ): Promise<AccessGatewayDto[]> {
    const ids = resolveFacilityFilter(user.facilityScope ?? null, facilityId);
    if (ids === null) return [];
    return this.codes.list(user.tenantId, ids ?? null);
  }

  @RequirePermission('access:manage')
  @Post('gateways/:id/retry')
  @HttpCode(HttpStatus.OK)
  retryGateway(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ retried: number }> {
    return this.codes.retry(user.tenantId, id, user.facilityScope ?? null);
  }

  /** «Quitar»: manda quitar de la controladora una ficha que TrasterOS no conoce. */
  @RequirePermission('access:manage')
  @Post('controllers/:id/unknown-refs/remove')
  @HttpCode(HttpStatus.OK)
  removeUnknownRef(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RemoveUnknownRefDto,
  ): Promise<{ queued: boolean }> {
    return this.inventory.removeUnknown(user.tenantId, id, body.ref, user.facilityScope ?? null);
  }

  /** «Resincronizar todo»: vuelve a poner todos los códigos en la controladora. */
  @RequirePermission('access:manage')
  @Post('controllers/:id/resync')
  @HttpCode(HttpStatus.OK)
  resyncController(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ removed: number }> {
    return this.inventory.resync(user.tenantId, id, user.facilityScope ?? null);
  }

  /** «Poner en hora» la controladora. */
  @RequirePermission('access:manage')
  @Post('controllers/:id/set-clock')
  @HttpCode(HttpStatus.OK)
  setControllerClock(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ id: string }> {
    return this.inventory.setClock(user.tenantId, id, user.facilityScope ?? null);
  }

  /** «Usar esta»: la controladora pasa a la dirección donde el gateway la ha encontrado. */
  @RequirePermission('access:manage')
  @Post('controllers/:id/use-found-address')
  @HttpCode(HttpStatus.OK)
  useFoundAddress(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ address: string }> {
    return this.support.useFoundAddress(user.tenantId, id, user.facilityScope ?? null);
  }

  /** «Levantar bloqueo»: repone el código si se quitó por PIN equivocados seguidos. */
  @RequirePermission('access:manage')
  @Post('credentials/:id/unlock')
  @HttpCode(HttpStatus.OK)
  unlockCredential(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ queued: number }> {
    return this.support.unlockCredential(user.tenantId, id, user.facilityScope ?? null);
  }

  /** En qué puertas está ya un acceso. */
  @RequirePermission('access:read')
  @Get('credentials/:id/doors')
  credentialDoors(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<AccessCodeDoorDto[]> {
    return this.codes.doorsOfCredential(user.tenantId, id, user.facilityScope ?? null);
  }

  @RequirePermission('access:manage')
  @Post('devices/test-connection')
  @HttpCode(HttpStatus.OK)
  testConnection(
    @Body() body: TestDeviceConnectionDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ supported: boolean; online: boolean; message?: string }> {
    return this.devices.testConnection(user.tenantId, body);
  }
}
