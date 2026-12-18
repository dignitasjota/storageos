import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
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
  GatewayEventsSchema,
  type GatewayOrdersDto,
  GatewayOrdersQuerySchema,
  GatewayResultsSchema,
  GatewayStatusSchema,
  type GatewayStatusResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../../common/decorators/public.decorator';
import { ThrottleLogin } from '../../../common/decorators/throttle-presets';

import { GatewayAgentService } from './gateway-agent.service';
import { GatewayOrdersService } from './gateway-orders.service';
import { GatewayReleasesService } from './gateway-releases.service';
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
class GatewayStatusDto extends createZodDto(GatewayStatusSchema) {}

/**
 * Rutas del programa del gateway. No hay usuarios: cada petición va firmada con la clave
 * del equipo. El límite es amplio porque varios centros pueden salir por la misma IP.
 */
@Public()
@Throttle({ default: { limit: 600, ttl: 60_000 } })
@Controller('gateway')
export class GatewayAgentController {
  constructor(
    private readonly agent: GatewayAgentService,
    private readonly orders: GatewayOrdersService,
    private readonly releases: GatewayReleasesService,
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
    @Param('version') version: string,
    @Param('arch') arch: string,
    @Res() res: Response,
  ): Promise<void> {
    const body = await this.releases.binary(version, arch);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(body.length));
    res.end(body);
  }
}
