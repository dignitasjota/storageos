import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, UseGuards } from '@nestjs/common';
import {
  type PlatformAlertLogDto,
  type PlatformAlertRunResultDto,
  type PlatformAlertSettingsDto,
  UpdatePlatformAlertSettingsSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { PlatformAlertLogService } from './platform-alert-log.service';
import { PlatformAlertsService } from './platform-alerts.service';
import { RequireSuperadmin } from './require-superadmin.decorator';

class UpdatePlatformAlertSettingsDto extends createZodDto(UpdatePlatformAlertSettingsSchema) {}

/** Config y disparo manual de las alertas proactivas de plataforma. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-alerts')
export class PlatformAlertsController {
  constructor(
    private readonly alerts: PlatformAlertsService,
    private readonly log: PlatformAlertLogService,
  ) {}

  /** Los últimos avisos enviados (email y chat). */
  @Get('log')
  async history(): Promise<PlatformAlertLogDto[]> {
    return this.log.list();
  }

  @Get()
  async get(): Promise<PlatformAlertSettingsDto> {
    return this.alerts.getSettings();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_alerts.settings_updated', undefined, { values: true })
  @Put()
  @HttpCode(HttpStatus.OK)
  async update(@Body() input: UpdatePlatformAlertSettingsDto): Promise<PlatformAlertSettingsDto> {
    return this.alerts.updateSettings(input);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_alerts.sent_manually', undefined, { result: true })
  @Post('run')
  @HttpCode(HttpStatus.OK)
  async run(): Promise<PlatformAlertRunResultDto> {
    return this.alerts.evaluateAndNotify();
  }
}
