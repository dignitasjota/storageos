import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, UseGuards } from '@nestjs/common';
import {
  UpdatePlatformRenewalNoticeSchema,
  type PlatformRenewalNoticeDto,
  type PlatformRenewalNoticeRunDto,
  type PlatformRenewalNoticeSettingsDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { assertNotRecovering } from '../../common/recovery/recovery-mode';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { PlatformRenewalNoticeService } from './platform-renewal-notice.service';

class UpdateRenewalNoticeDto extends createZodDto(UpdatePlatformRenewalNoticeSchema) {}

/**
 * Aviso de renovación a quien paga la suscripción a mano. Leer: también
 * soporte; cambiar y enviar: superadmin.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/renewal-notices')
export class PlatformRenewalNoticeController {
  constructor(private readonly service: PlatformRenewalNoticeService) {}

  @Get('settings')
  getSettings(): Promise<PlatformRenewalNoticeSettingsDto> {
    return this.service.getSettings();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.renewal_notices.settings_updated', undefined, { values: true })
  @Put('settings')
  updateSettings(@Body() body: UpdateRenewalNoticeDto): Promise<PlatformRenewalNoticeSettingsDto> {
    return this.service.updateSettings(body);
  }

  @Get()
  list(): Promise<PlatformRenewalNoticeDto[]> {
    return this.service.listRecent();
  }

  /** «Enviar ahora»: lo mismo que la tarea diaria (también con el aviso apagado). */
  @RequireSuperadmin()
  @AdminAudit('admin.renewal_notices.run', undefined, { result: true })
  @Post('run')
  @HttpCode(HttpStatus.OK)
  run(): Promise<PlatformRenewalNoticeRunDto> {
    assertNotRecovering();
    return this.service.run(new Date(), { force: true });
  }
}
