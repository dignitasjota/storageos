import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  PushSubscribeSchema,
  PushUnsubscribeSchema,
  type StaffPushDeviceDto,
  type StaffPushStatusDto,
  type StaffPushTestResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { ThrottleLogin } from '../../common/decorators/throttle-presets';

import { PushService } from './push.service';

class PushSubscribeDto extends createZodDto(PushSubscribeSchema) {}
class PushUnsubscribeDto extends createZodDto(PushUnsubscribeSchema) {}

/**
 * Push en el móvil del equipo (PWA del panel). Cada usuario lo activa en su
 * dispositivo; no hace falta permiso especial.
 */
@Controller('me/push')
export class PushStaffController {
  constructor(private readonly push: PushService) {}

  /** Clave pública y si este dispositivo (`endpoint`) ya lo tiene activado. */
  @Get()
  async status(
    @CurrentUser() user: AuthenticatedUser,
    @Query('endpoint') endpoint?: string,
  ): Promise<StaffPushStatusDto> {
    return {
      publicKey: this.push.getPublicKey(),
      subscribed: endpoint
        ? await this.push.isUserSubscribed(user.tenantId, user.sub, endpoint)
        : false,
    };
  }

  @Post('subscribe')
  @HttpCode(HttpStatus.NO_CONTENT)
  async subscribe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: PushSubscribeDto,
    @Headers('user-agent') userAgent?: string,
  ): Promise<void> {
    await this.push.subscribeUser(user.tenantId, user.sub, body, userAgent);
  }

  /** Mis dispositivos con avisos; `endpoint` marca el actual. */
  @Get('devices')
  devices(
    @CurrentUser() user: AuthenticatedUser,
    @Query('endpoint') endpoint?: string,
  ): Promise<StaffPushDeviceDto[]> {
    return this.push.listUserDevices(user.tenantId, user.sub, endpoint);
  }

  @Delete('devices/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeDevice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    if (!(await this.push.removeUserDevice(user.tenantId, user.sub, id))) {
      throw new NotFoundException('Dispositivo no encontrado');
    }
  }

  @Post('test')
  @ThrottleLogin()
  @HttpCode(HttpStatus.OK)
  async test(@CurrentUser() user: AuthenticatedUser): Promise<StaffPushTestResultDto> {
    if (!this.push.getPublicKey()) {
      throw new ConflictException({
        code: 'push_not_configured',
        message: 'Los avisos al móvil aún no están disponibles.',
      });
    }
    const result = await this.push.sendTestToUser(user.tenantId, user.sub);
    if (result.sent + result.failed === 0) {
      throw new ConflictException({
        code: 'push_no_devices',
        message: 'No tienes ningún dispositivo con los avisos activados.',
      });
    }
    return result;
  }

  @Post('unsubscribe')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unsubscribe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: PushUnsubscribeDto,
  ): Promise<void> {
    await this.push.unsubscribeUser(user.tenantId, user.sub, body.endpoint);
  }
}
