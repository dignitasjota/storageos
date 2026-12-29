import { pipeline } from 'node:stream/promises';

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
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  type GatewayConfigDto,
  type GatewayEnrolResultDto,
  GatewayEnrolSchema,
  GatewayAlertSchema,
  GatewayEventsSchema,
  GatewayInventorySchema,
  type GatewayMaintenanceAgentDto,
  GatewayMaintenanceClosedSchema,
  GatewayMaintenanceReadySchema,
  type GatewayOrdersDto,
  GatewayOrdersQuerySchema,
  GatewayResultsSchema,
  GatewayStatusSchema,
  GatewaySupportLogsSchema,
  type GatewayStatusResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../../common/decorators/public.decorator';
import { ThrottleLogin } from '../../../common/decorators/throttle-presets';
import { RecoveryModeGuard } from '../../../common/recovery/recovery-mode.guard';
import { PrismaAdminService } from '../../database/prisma-admin.service';

import { GatewayAgentService } from './gateway-agent.service';
import { GatewayAlertsService } from './gateway-alerts.service';
import { GatewayInventoryService } from './gateway-inventory.service';
import { GatewayMaintenanceService } from './gateway-maintenance.service';
import { GatewayOrdersService } from './gateway-orders.service';
import { GatewayReleasesService } from './gateway-releases.service';
import { GatewaySupportService } from './gateway-support.service';
import {
  CurrentGateway,
  GatewayEnrolGuard,
  GatewayGuard,
  type GatewayIdentity,
} from './gateway.guard';

import type { Response } from 'express';

class GatewayEnrolDto extends createZodDto(GatewayEnrolSchema) {}
class GatewayOrdersQueryDto extends createZodDto(GatewayOrdersQuerySchema) {}
class GatewayResultsDto extends createZodDto(GatewayResultsSchema) {}
class GatewayEventsDto extends createZodDto(GatewayEventsSchema) {}
class GatewayInventoryDto extends createZodDto(GatewayInventorySchema) {}
class GatewayAlertDto extends createZodDto(GatewayAlertSchema) {}
class GatewayStatusDto extends createZodDto(GatewayStatusSchema) {}
class GatewaySupportLogsDto extends createZodDto(GatewaySupportLogsSchema) {}
class GatewayMaintenanceReadyDto extends createZodDto(GatewayMaintenanceReadySchema) {}
class GatewayMaintenanceClosedDto extends createZodDto(GatewayMaintenanceClosedSchema) {}

/**
 * Rutas del programa del gateway. No hay usuarios: cada petición va firmada con la clave
 * del equipo. El límite es amplio porque varios centros pueden salir por la misma IP.
 */
@Public()
@Throttle({ default: { limit: 600, ttl: 60_000 } })
@UseGuards(RecoveryModeGuard)
@Controller('gateway')
export class GatewayAgentController {
  constructor(
    private readonly agent: GatewayAgentService,
    private readonly orders: GatewayOrdersService,
    private readonly releases: GatewayReleasesService,
    private readonly maintenance: GatewayMaintenanceService,
    private readonly inventory: GatewayInventoryService,
    private readonly alerts: GatewayAlertsService,
    private readonly support: GatewaySupportService,
    private readonly admin: PrismaAdminService,
  ) {}

  @ThrottleLogin()
  @UseGuards(GatewayEnrolGuard)
  @Post('enrol')
  @HttpCode(HttpStatus.OK)
  enrol(@Body() input: GatewayEnrolDto): Promise<GatewayEnrolResultDto> {
    return this.agent.enrol(input);
  }

  @UseGuards(GatewayGuard)
  @Get('config')
  config(@CurrentGateway() gw: GatewayIdentity): Promise<GatewayConfigDto> {
    return this.agent.config(gw);
  }

  /** Espera larga (`?wait=25`): contesta en cuanto hay una orden. */
  @UseGuards(GatewayGuard)
  @Get('orders')
  next(
    @CurrentGateway() gw: GatewayIdentity,
    @Query() query: GatewayOrdersQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<GatewayOrdersDto> {
    return this.agent.poll(
      gw,
      { waitMs: query.wait * 1000, configVersion: query.config },
      (closed) => res.on('close', closed),
    );
  }

  @UseGuards(GatewayGuard)
  @Post('results')
  @HttpCode(HttpStatus.OK)
  results(
    @CurrentGateway() gw: GatewayIdentity,
    @Body() input: GatewayResultsDto,
  ): Promise<{ accepted: number }> {
    return this.orders.results(gw, input);
  }

  @UseGuards(GatewayGuard)
  @Post('events')
  @HttpCode(HttpStatus.OK)
  events(
    @CurrentGateway() gw: GatewayIdentity,
    @Body() input: GatewayEventsDto,
  ): Promise<{ imported: number }> {
    return this.agent.events(gw, input);
  }

  /** Fichas que tiene hoy una controladora (referencias, nunca PIN). */
  @UseGuards(GatewayGuard)
  @Post('inventory')
  @HttpCode(HttpStatus.OK)
  inventoryOf(
    @CurrentGateway() gw: GatewayIdentity,
    @Body() input: GatewayInventoryDto,
  ): Promise<{ ok: true }> {
    return this.inventory.inventory(gw, input);
  }

  /** Aviso en directo de una puerta: forzada, abierta demasiado tiempo, sabotaje, coacción. */
  @UseGuards(GatewayGuard)
  @Post('alerts')
  @HttpCode(HttpStatus.OK)
  alert(
    @CurrentGateway() gw: GatewayIdentity,
    @Body() input: GatewayAlertDto,
  ): Promise<{ ok: true }> {
    return this.alerts.alert(gw, input);
  }

  /** Los registros del agente que pidió una orden `support_logs`. */
  @UseGuards(GatewayGuard)
  @Post('support/logs')
  @HttpCode(HttpStatus.OK)
  supportLogs(
    @CurrentGateway() gw: GatewayIdentity,
    @Body() input: GatewaySupportLogsDto,
  ): Promise<{ ok: true }> {
    return this.support.storeLogs(gw, input);
  }

  /** Estado del equipo; contesta con la versión que le toca instalar, si hay. */
  @UseGuards(GatewayGuard)
  @Post('status')
  @HttpCode(HttpStatus.OK)
  status(
    @CurrentGateway() gw: GatewayIdentity,
    @Body() input: GatewayStatusDto,
  ): Promise<GatewayStatusResultDto> {
    return this.agent.status(gw, input);
  }

  /** El binario de una versión publicada (el gateway comprueba la firma antes de usarlo). */
  @UseGuards(GatewayGuard)
  @Get('releases/:version/:arch')
  async release(
    @CurrentGateway() gw: GatewayIdentity,
    @Param('version') version: string,
    @Param('arch') arch: string,
    @Res() res: Response,
  ): Promise<void> {
    const { updateChannel } = await this.admin.gateway.findUniqueOrThrow({
      where: { id: gw.id },
      select: { updateChannel: true },
    });
    // En flujo: todos actualizan en la misma franja y el binario no cabe muchas veces en memoria.
    const { stream, size } = await this.releases.binary(version, arch, { updateChannel });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    try {
      await pipeline(stream, res);
    } catch {
      // El gateway cortó la descarga (o se cayó el almacén a mitad): ya no hay respuesta que dar.
      res.destroy();
    }
  }

  /** Sesión de mantenimiento abierta para este equipo (lo pregunta su servicio aparte). */
  @UseGuards(GatewayGuard)
  @Get('maintenance')
  maintenanceSession(@CurrentGateway() gw: GatewayIdentity): Promise<GatewayMaintenanceAgentDto> {
    return this.maintenance.agentSession(gw);
  }

  /** El túnel y el SSH están listos. */
  @UseGuards(GatewayGuard)
  @Post('maintenance/:id/ready')
  @HttpCode(HttpStatus.OK)
  maintenanceReady(
    @CurrentGateway() gw: GatewayIdentity,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: GatewayMaintenanceReadyDto,
  ): Promise<{ ok: true }> {
    return this.maintenance.ready(gw, id, input);
  }

  /** El gateway ha cerrado la sesión (vencida, cerrada desde aquí o por un error). */
  @UseGuards(GatewayGuard)
  @Post('maintenance/:id/closed')
  @HttpCode(HttpStatus.OK)
  maintenanceClosed(
    @CurrentGateway() gw: GatewayIdentity,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: GatewayMaintenanceClosedDto,
  ): Promise<{ ok: true }> {
    return this.maintenance.closed(gw, id, input);
  }
}
