import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  CorrectServiceIncidentSchema,
  MaintenanceSchema,
  UpdateServiceStatusSchema,
  type AdminMaintenanceDto,
  type AdminServiceStatusDto,
  type ServiceIncidentPageDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { MaintenanceWindowsService } from './maintenance.service';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { SupportServiceStatusService } from './support-service-status.service';

class UpdateServiceStatusDto extends createZodDto(UpdateServiceStatusSchema) {}
class CorrectServiceIncidentDto extends createZodDto(CorrectServiceIncidentSchema) {}
class MaintenanceDto extends createZodDto(MaintenanceSchema) {}

/** Estado del servicio que se enseña a los negocios en Soporte. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/service-status')
export class SupportServiceStatusAdminController {
  constructor(
    private readonly status: SupportServiceStatusService,
    private readonly maintenances: MaintenanceWindowsService,
  ) {}

  @Get()
  get(): Promise<AdminServiceStatusDto> {
    return this.status.getForAdmin();
  }

  /** Incidencias anteriores a las que trae el estado. */
  @Get('incidents')
  incidents(
    @Query('cursor', new ParseUUIDPipe({ optional: true })) cursor?: string,
  ): Promise<ServiceIncidentPageDto> {
    return this.status.incidents(cursor);
  }

  @Put()
  @RequireSuperadmin()
  @AdminAudit('admin.service_status.updated', undefined, { values: true })
  update(
    @Body() body: UpdateServiceStatusDto,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<AdminServiceStatusDto> {
    return this.status.update(body, superAdminId);
  }

  @Patch('incidents/:id')
  @RequireSuperadmin()
  @AdminAudit('admin.service_status.incident_corrected', undefined, { values: true })
  correct(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: CorrectServiceIncidentDto,
  ): Promise<AdminServiceStatusDto> {
    return this.status.correctIncident(id, body);
  }

  @Post('maintenances')
  @RequireSuperadmin()
  @AdminAudit('admin.maintenance.created', undefined, { values: true })
  createMaintenance(
    @Body() body: MaintenanceDto,
    @CurrentSuperAdmin('sub') superAdminId: string,
  ): Promise<AdminMaintenanceDto> {
    return this.maintenances.create(body, superAdminId);
  }

  @Put('maintenances/:id')
  @RequireSuperadmin()
  @AdminAudit('admin.maintenance.updated', undefined, { values: true })
  updateMaintenance(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: MaintenanceDto,
  ): Promise<AdminMaintenanceDto> {
    return this.maintenances.update(id, body);
  }

  @Post('maintenances/:id/finish')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  @AdminAudit('admin.maintenance.finished')
  finishMaintenance(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminMaintenanceDto> {
    return this.maintenances.finish(id);
  }

  @Post('maintenances/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  @AdminAudit('admin.maintenance.cancelled')
  cancelMaintenance(@Param('id', new ParseUUIDPipe()) id: string): Promise<AdminMaintenanceDto> {
    return this.maintenances.cancel(id);
  }
}
