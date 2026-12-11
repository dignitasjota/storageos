import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, UseGuards } from '@nestjs/common';
import {
  type ChatAlertSaveResultDto,
  type ChatAlertSendResultDto,
  type ChatAlertSettingsDto,
  UpdateChatAlertSettingsSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { runManualAlert } from './alert-delivery';
import { ChatAlertsService } from './chat-alerts.service';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

class UpdateChatAlertSettingsDto extends createZodDto(UpdateChatAlertSettingsSchema) {}

/** Avisos del panel admin por Telegram y Slack. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/chat-alerts')
export class ChatAlertsController {
  constructor(
    private readonly chat: ChatAlertsService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Get()
  get(): Promise<ChatAlertSettingsDto> {
    return this.chat.getSettings();
  }

  @RequireSuperadmin()
  // El resultado no lleva el token ni el webhook: dice cómo ha quedado.
  @AdminAudit('admin.chat_alerts.settings_updated', undefined, { result: true })
  @Put()
  update(
    @Body() input: UpdateChatAlertSettingsDto,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<ChatAlertSaveResultDto> {
    return runManualAlert(this.admin, superAdminId, () => this.chat.saveAndCheck(input));
  }

  @RequireSuperadmin()
  @AdminAudit('admin.chat_alerts.test_sent', undefined, { result: true })
  @Post('test')
  @HttpCode(HttpStatus.OK)
  test(@CurrentSuperAdmin('sub') superAdminId: string): Promise<ChatAlertSendResultDto> {
    return runManualAlert(this.admin, superAdminId, () => this.chat.sendTest());
  }

  /** Manda ya lo urgente del «Hoy» (aunque el aviso diario esté apagado). */
  @RequireSuperadmin()
  @AdminAudit('admin.chat_alerts.daily_sent_manually', undefined, { result: true })
  @Post('daily/run')
  @HttpCode(HttpStatus.OK)
  runDaily(@CurrentSuperAdmin('sub') superAdminId: string): Promise<ChatAlertSendResultDto> {
    return runManualAlert(this.admin, superAdminId, () => this.chat.sendDaily(true));
  }
}
