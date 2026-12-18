import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  GatewayArchEnum,
  type GatewayLatestReleaseDto,
  type GatewayReleaseDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../../common/decorators/public.decorator';

import { CreateGatewayReleaseSchema, GatewayReleasesService } from './gateway-releases.service';

class CreateGatewayReleaseDto extends createZodDto(CreateGatewayReleaseSchema) {}

/**
 * Versiones del programa del gateway que sube la CI de su repositorio (con
 * `GATEWAY_RELEASE_TOKEN`), y la última estable para el script de instalación.
 */
@Public()
@Throttle({ default: { limit: 30, ttl: 60_000 } })
@Controller()
export class GatewayReleasesController {
  constructor(private readonly releases: GatewayReleasesService) {}

  @Post('gateway-releases')
  @HttpCode(HttpStatus.CREATED)
  create(
    @Headers('authorization') auth: string | undefined,
    @Body() input: CreateGatewayReleaseDto,
  ) {
    this.releases.assertReleaseToken(auth);
    return this.releases.create(input);
  }

  @Post('gateway-releases/:id/complete')
  @HttpCode(HttpStatus.OK)
  complete(
    @Headers('authorization') auth: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<GatewayReleaseDto> {
    this.releases.assertReleaseToken(auth);
    return this.releases.complete(id);
  }

  @Get('public/gateway-releases/latest/:arch')
  latest(@Param('arch') arch: string): Promise<GatewayLatestReleaseDto> {
    const parsed = GatewayArchEnum.safeParse(arch);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_arch',
        message: 'Arquitectura no válida: arm64, armv7 o amd64',
      });
    }
    return this.releases.latestStable(parsed.data);
  }
}
