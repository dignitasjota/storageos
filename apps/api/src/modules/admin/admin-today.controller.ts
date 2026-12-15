import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  AssignTodaySchema,
  ChargeAddonSchema,
  CreateTodaySnoozeSchema,
  TodayBatchSchema,
  TodayFailedJobsSchema,
  TodaySummarySettingsSchema,
  UndoTodaySnoozeSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminTodayToolsService } from './admin-today-tools.service';
import { AdminTodayService, type TodayActor } from './admin-today.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type {
  AdminTodayBatchResultDto,
  AdminTodayCountDto,
  AdminTodayDto,
  AdminTodaySummarySettingsDto,
  AdminTodayTrendDayDto,
  AdminTodayVisitDto,
} from '@storageos/shared';
import type { Request } from 'express';

class ChargeAddonDto extends createZodDto(ChargeAddonSchema) {}
class CreateTodaySnoozeDto extends createZodDto(CreateTodaySnoozeSchema) {}
class AssignTodayDto extends createZodDto(AssignTodaySchema) {}
class TodaySummaryDto extends createZodDto(TodaySummarySettingsSchema) {}
class UndoTodaySnoozeDto extends createZodDto(UndoTodaySnoozeSchema) {}
class TodayBatchDto extends createZodDto(TodayBatchSchema) {}
class TodayFailedJobsDto extends createZodDto(TodayFailedJobsSchema) {}

const actorOf = (admin: AuthenticatedSuperAdmin, req: Request): TodayActor => ({
  superAdminId: admin.sub,
  role: admin.role,
  ipAddress: req.ip ?? null,
  userAgent: req.header('user-agent') ?? null,
});

/**
 * Panel «Hoy» del super admin: acciones pendientes del día (cobros de add-ons,
 * trials por expirar, past_due, seguimientos vencidos). `@Public()` salta el
 * JwtAuthGuard de tenant; solo el super admin (`AdminGuard`).
 */
@Public()
@Controller('admin/today')
@UseGuards(AdminGuard)
export class AdminTodayController {
  constructor(
    private readonly service: AdminTodayService,
    private readonly tools: AdminTodayToolsService,
  ) {}

  /** Encarga un aviso a alguien (tickets y leads tienen su propia asignación). */
  @AdminAudit('admin.today.assigned', undefined, { values: true })
  @Post('assign')
  @HttpCode(HttpStatus.NO_CONTENT)
  async assign(
    @Body() input: AssignTodayDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<void> {
    await this.tools.assign(input, admin.sub);
  }

  /** Tu resumen diario de «Hoy». */
  @Get('summary-settings')
  summarySettings(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<AdminTodaySummarySettingsDto> {
    return this.tools.summarySettings(admin.sub);
  }

  @Put('summary-settings')
  saveSummarySettings(
    @Body() input: TodaySummaryDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<AdminTodaySummarySettingsDto> {
    return this.tools.saveSummarySettings(admin.sub, input);
  }

  /** «Enviármelo ahora» (solo a quien lo pide). */
  @Post('summary-settings/test')
  @HttpCode(HttpStatus.NO_CONTENT)
  async testSummary(@CurrentSuperAdmin() admin: AuthenticatedSuperAdmin): Promise<void> {
    await this.tools.sendSummaryTo(admin.sub);
  }

  @Get('trend')
  trend(): Promise<AdminTodayTrendDayDto[]> {
    return this.tools.trend();
  }

  /** La bandeja entera. `?fresh=1` (la página) no usa la copia de 30 s. */
  @Get()
  today(@Query('fresh') fresh?: string): Promise<AdminTodayDto> {
    return this.service.getToday({ fresh: fresh === '1' || fresh === 'true' });
  }

  /** Solo el número de urgentes, para el contador del menú (copia de 30 s). */
  @Get('count')
  async count(): Promise<AdminTodayCountDto> {
    return { urgentCount: await this.service.getUrgentCount() };
  }

  /**
   * «Desde tu última visita»: lo nuevo, lo resuelto y lo que ha empeorado, y
   * guarda la foto de ahora. La página lo pide una vez al abrirse.
   */
  @Post('visit')
  @HttpCode(HttpStatus.OK)
  visit(@CurrentSuperAdmin() admin: AuthenticatedSuperAdmin): Promise<AdminTodayVisitDto> {
    return this.service.visit(admin.sub);
  }

  /**
   * Varios avisos a la vez: apartar, asignarme o recordar el pago (este último,
   * solo el rol superadmin: lo comprueba el servicio).
   */
  @AdminAudit('admin.today.batch', undefined, { values: true })
  @Post('batch')
  @HttpCode(HttpStatus.OK)
  batch(
    @Body() input: TodayBatchDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminTodayBatchResultDto> {
    return this.service.batch(input, actorOf(admin, req));
  }

  /** Reintenta trabajos fallidos de las colas. */
  @RequireSuperadmin()
  @Post('failed-jobs/retry')
  @HttpCode(HttpStatus.OK)
  retryJobs(
    @Body() input: TodayFailedJobsDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminTodayBatchResultDto> {
    return this.service.retryJobs(input, actorOf(admin, req));
  }

  /** Marca trabajos fallidos como revisados: dejan de contar en «Hoy». */
  @RequireSuperadmin()
  @Post('failed-jobs/review')
  @HttpCode(HttpStatus.OK)
  reviewJobs(
    @Body() input: TodayFailedJobsDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminTodayBatchResultDto> {
    return this.service.reviewJobs(input, actorOf(admin, req));
  }

  /** Aparta un aviso unos días (también el rol soporte: no cambia nada del tenant). */
  @AdminAudit('admin.today.snoozed')
  @Post('snoozes')
  @HttpCode(HttpStatus.NO_CONTENT)
  async snooze(
    @Body() input: CreateTodaySnoozeDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
  ): Promise<void> {
    await this.service.snooze(input, admin.sub);
  }

  /** «Deshacer» justo después de apartar. */
  @AdminAudit('admin.today.unsnoozed')
  @Post('snoozes/undo')
  @HttpCode(HttpStatus.NO_CONTENT)
  async undoSnooze(@Body() input: UndoTodaySnoozeDto): Promise<void> {
    await this.service.undoSnooze(input.kind, input.ref);
  }

  @AdminAudit('admin.today.unsnoozed')
  @Delete('snoozes/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unsnooze(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.service.unsnooze(id);
  }

  @RequireSuperadmin()
  @Post('addon-charges/:tenantAddonId/charge')
  chargeAddon(
    @Param('tenantAddonId', new ParseUUIDPipe()) tenantAddonId: string,
    @Body() body: ChargeAddonDto,
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Req() req: Request,
  ): Promise<AdminTodayDto> {
    return this.service.chargeAddon(
      tenantAddonId,
      body.provider,
      {
        superAdminId: admin.sub,
        ipAddress: req.ip ?? null,
        userAgent: req.header('user-agent') ?? null,
      },
      { expectedDue: body.expectedDue ?? null },
    );
  }
}
