import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  type AdminAlertChannelStatusDto,
  type AdminAlertChannelTestDto,
  type AdminAlertDeliveryDto,
  AdminAlertHistoryQuerySchema,
  type PlatformAlertHistoryPageDto,
  UpdateAdminAlertDeliverySchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { AlertCenterService } from './alert-center.service';
import { runManualAlert } from './alert-delivery';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { PlatformAlertLogService } from './platform-alert-log.service';
import { RequireSuperadmin } from './require-superadmin.decorator';

class UpdateAlertDeliveryDto extends createZodDto(UpdateAdminAlertDeliverySchema) {}
class AlertHistoryQueryDto extends createZodDto(AdminAlertHistoryQuerySchema) {}

/** Canales de los avisos al super admin, su estado y su historial. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-alerts')
export class AlertCenterController {
  constructor(
    private readonly center: AlertCenterService,
    private readonly log: PlatformAlertLogService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Get('delivery')
  delivery(): Promise<AdminAlertDeliveryDto> {
    return this.center.getDelivery();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.alert_delivery.updated', undefined, { values: true })
  @Put('delivery')
  updateDelivery(@Body() input: UpdateAlertDeliveryDto): Promise<AdminAlertDeliveryDto> {
    return this.center.updateDelivery(input);
  }

  @Get('channels')
  channels(): Promise<AdminAlertChannelStatusDto[]> {
    return this.center.channels();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.alert_channels.tested')
  @Post('channels/test')
  @HttpCode(HttpStatus.OK)
  test(@CurrentSuperAdmin('sub') superAdminId: string): Promise<AdminAlertChannelTestDto[]> {
    return runManualAlert(this.admin, superAdminId, () => this.center.testAll());
  }

  @Get('history')
  history(@Query() query: AlertHistoryQueryDto): Promise<PlatformAlertHistoryPageDto> {
    return this.log.page(query);
  }
}
