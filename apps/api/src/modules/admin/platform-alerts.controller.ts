import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, UseGuards } from '@nestjs/common';
import {
  type PlatformAlertLogDto,
  type PlatformAlertRunResultDto,
  type PlatformAlertSettingsDto,
  UpdatePlatformAlertSettingsSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { runManualAlert } from './alert-delivery';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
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
    private readonly admin: PrismaAdminService,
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
  async run(@CurrentSuperAdmin('sub') superAdminId: string): Promise<PlatformAlertRunResultDto> {
    return runManualAlert(this.admin, superAdminId, () => this.alerts.evaluateAndNotify());
  }
}
