import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  AcceptCertSchema,
  type AdminGatewayDto,
  type AdminGatewaySupportOrderDto,
  CreateControllerDoorSchema,
  CreateControllerSchema,
  CreateGatewaySchema,
  SupportOrderSchema,
  type GatewayEnrolCodeDto,
  UpdateControllerDoorSchema,
  UpdateControllerSchema,
  UpdateGatewaySchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { GatewaySupportService } from '../access/gateway/gateway-support.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGatewaysService } from './admin-gateways.service';
import { AdminGuard } from './admin.guard';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { ReplacedCodes } from '../access/access-integrations.service';

class CreateGatewayDto extends createZodDto(CreateGatewaySchema) {}
class UpdateGatewayDto extends createZodDto(UpdateGatewaySchema) {}
class CreateControllerDto extends createZodDto(CreateControllerSchema) {}
class UpdateControllerDto extends createZodDto(UpdateControllerSchema) {}
class CreateControllerDoorDto extends createZodDto(CreateControllerDoorSchema) {}
class UpdateControllerDoorDto extends createZodDto(UpdateControllerDoorSchema) {}
class SupportOrderDto extends createZodDto(SupportOrderSchema) {}
class AcceptCertDto extends createZodDto(AcceptCertSchema) {}

/** Gateways de accesos de un negocio. Los ve soporte; los cambia el superadmin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/tenants/:tenantId/gateways')
export class AdminGatewaysController {
  constructor(
    private readonly gateways: AdminGatewaysService,
    private readonly support: GatewaySupportService,
  ) {}

  @Get()
  list(@Param('tenantId', ParseUUIDPipe) tenantId: string): Promise<AdminGatewayDto[]> {
    return this.gateways.list(tenantId);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.created', 'Gateway')
  @Post()
  create(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() input: CreateGatewayDto,
  ): Promise<GatewayEnrolCodeDto> {
    return this.gateways.create(tenantId, input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.updated', 'Gateway')
  @Patch(':id')
  update(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: UpdateGatewayDto,
  ): Promise<AdminGatewayDto> {
    return this.gateways.update(tenantId, id, input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.code_renewed', 'Gateway')
  @Post(':id/enrol-code')
  @HttpCode(HttpStatus.OK)
  renewCode(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<GatewayEnrolCodeDto> {
    return this.gateways.renewCode(tenantId, id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.disconnected', 'Gateway')
  @Post(':id/disconnect')
  @HttpCode(HttpStatus.OK)
  disconnect(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminGatewayDto> {
    return this.gateways.disconnect(tenantId, id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.lost', 'Gateway')
  @Post(':id/lost')
  @HttpCode(HttpStatus.OK)
  lost(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ReplacedCodes> {
    return this.gateways.lost(tenantId, id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.controller_added', 'Gateway')
  @Post(':id/controllers')
  addController(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: CreateControllerDto,
  ): Promise<AdminGatewayDto> {
    return this.gateways.addController(tenantId, id, input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.controller_updated', 'Gateway')
  @Patch(':id/controllers/:controllerId')
  updateController(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('controllerId', ParseUUIDPipe) controllerId: string,
    @Body() input: UpdateControllerDto,
  ): Promise<AdminGatewayDto> {
    return this.gateways.updateController(tenantId, id, controllerId, input);
  }

  /** `?force=1`: la controladora ya no existe y sus códigos dan igual. */
  @RequireSuperadmin()
  @AdminAudit('admin.gateway.controller_removed', 'Gateway')
  @Delete(':id/controllers/:controllerId')
  removeController(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('controllerId', ParseUUIDPipe) controllerId: string,
    @Query('force') force?: string,
  ): Promise<AdminGatewayDto> {
    return this.gateways.removeController(tenantId, id, controllerId, force === '1');
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.door_added', 'Gateway')
  @Post(':id/controllers/:controllerId/doors')
  addDoor(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('controllerId', ParseUUIDPipe) controllerId: string,
    @Body() input: CreateControllerDoorDto,
  ): Promise<AdminGatewayDto> {
    return this.gateways.addDoor(tenantId, id, controllerId, input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.door_updated', 'Gateway')
  @Patch(':id/controllers/:controllerId/doors/:deviceId')
  updateDoor(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('controllerId', ParseUUIDPipe) controllerId: string,
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @Body() input: UpdateControllerDoorDto,
  ): Promise<AdminGatewayDto> {
    return this.gateways.updateDoor(tenantId, id, controllerId, deviceId, input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.gateway.door_removed', 'Gateway')
  @Delete(':id/controllers/:controllerId/doors/:deviceId')
  removeDoor(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('controllerId', ParseUUIDPipe) controllerId: string,
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
  ): Promise<AdminGatewayDto> {
    return this.gateways.removeDoor(tenantId, id, controllerId, deviceId);
  }

  /** Las últimas órdenes de soporte, con su resultado y los registros pedidos. */
  @RequireSuperadmin()
  @Get(':id/support-orders')
  supportOrders(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AdminGatewaySupportOrderDto[]> {
    return this.support.list(tenantId, id);
  }

  /** Reiniciar el agente, pedir sus registros o probar una controladora. */
  @RequireSuperadmin()
  @AdminAudit('admin.gateway.support_order', 'Gateway', { values: true })
  @Post(':id/support')
  @HttpCode(HttpStatus.OK)
  requestSupport(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SupportOrderDto,
  ): Promise<AdminGatewaySupportOrderDto> {
    return this.support.request(tenantId, id, input);
  }

  /** Acepta el certificado nuevo de una controladora (la huella debe ser la que se ha visto). */
  @RequireSuperadmin()
  @AdminAudit('admin.gateway.cert_accepted', 'Gateway', { values: true })
  @Post(':id/controllers/:controllerId/accept-cert')
  @HttpCode(HttpStatus.OK)
  acceptCert(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('controllerId', ParseUUIDPipe) controllerId: string,
    @Body() input: AcceptCertDto,
  ): Promise<AdminGatewaySupportOrderDto> {
    return this.support.acceptCert(tenantId, id, controllerId, input.fingerprint);
  }
}
