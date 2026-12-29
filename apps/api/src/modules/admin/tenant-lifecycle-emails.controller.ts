import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, UseGuards } from '@nestjs/common';
import {
  UpdateTenantLifecycleSettingsSchema,
  type TenantLifecycleRunResultDto,
  type TenantLifecycleSettingsDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { assertNotRecovering } from '../../common/recovery/recovery-mode';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { TenantLifecycleEmailsService } from './tenant-lifecycle-emails.service';

class UpdateTenantLifecycleSettingsDto extends createZodDto(UpdateTenantLifecycleSettingsSchema) {}

/**
 * Qué correos automáticos salen a los tenants y el disparo manual («ejecutar
 * ahora»). Restringido al rol `superadmin` porque envía correos a clientes y
 * cambia el estado de cuentas.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/tenant-lifecycle')
export class TenantLifecycleEmailsController {
  constructor(private readonly lifecycle: TenantLifecycleEmailsService) {}

  /** Los interruptores (lo puede ver también soporte). */
  @Get('settings')
  settings(): Promise<TenantLifecycleSettingsDto> {
    return this.lifecycle.getSettings();
  }

  /** Guarda solo estos interruptores: no pisa los ajustes de las alertas. */
  @Put('settings')
  @RequireSuperadmin()
  @AdminAudit('admin.tenant_lifecycle.settings_updated', undefined, { values: true })
  updateSettings(
    @Body() body: UpdateTenantLifecycleSettingsDto,
  ): Promise<TenantLifecycleSettingsDto> {
    return this.lifecycle.updateSettings(body);
  }

  /** Qué saldría ahora, sin enviar nada ni cambiar ninguna cuenta. */
  @Post('run/preview')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  preview(): Promise<TenantLifecycleRunResultDto> {
    return this.lifecycle.run({ dryRun: true });
  }

  @Post('run')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  @AdminAudit('admin.tenant_lifecycle.run', undefined, { result: true })
  async run(): Promise<TenantLifecycleRunResultDto> {
    assertNotRecovering();
    return this.lifecycle.run();
  }
}
