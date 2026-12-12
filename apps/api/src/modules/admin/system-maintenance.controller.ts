import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { StartMaintenanceSchema } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SystemMaintenanceService } from './system-maintenance.service';

import type { AdminSystemMaintenanceDto } from '@storageos/shared';

class StartMaintenanceDto extends createZodDto(StartMaintenanceSchema) {}

/** Callar los avisos del sistema durante un despliegue. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/system-maintenance')
export class SystemMaintenanceController {
  constructor(private readonly maintenance: SystemMaintenanceService) {}

  @Get()
  state(): Promise<AdminSystemMaintenanceDto> {
    return this.maintenance.state();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.system.maintenance_started', undefined, { result: true })
  @Post()
  @HttpCode(HttpStatus.OK)
  start(
    @CurrentSuperAdmin('sub') superAdminId: string,
    @Body() body: StartMaintenanceDto,
  ): Promise<AdminSystemMaintenanceDto> {
    return this.maintenance.start(superAdminId, body.minutes, body.note);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.system.maintenance_ended')
  @Delete()
  @HttpCode(HttpStatus.OK)
  end(): Promise<AdminSystemMaintenanceDto> {
    return this.maintenance.end();
  }
}
