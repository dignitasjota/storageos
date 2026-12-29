import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  DUNNING_TEMPLATE_KINDS,
  DunningHistoryQuerySchema,
  DunningTemplatePreviewSchema,
  DunningTemplateSchema,
  UpdatePlatformDunningSettingsSchema,
  type DunningHistoryDto,
  type DunningPreviewDto,
  type DunningRunResultDto,
  type DunningTemplateKind,
  type DunningTemplatePreviewDto,
  type DunningTemplatesDto,
  type PlatformDunningSettingsDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { assertNotRecovering } from '../../common/recovery/recovery-mode';
import { AdminAudit } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { PlatformDunningHistoryService } from './platform-dunning-history.service';
import { PlatformDunningService } from './platform-dunning.service';

class UpdateDunningDto extends createZodDto(UpdatePlatformDunningSettingsSchema) {}
class DunningTemplateDto extends createZodDto(DunningTemplateSchema) {}
class DunningTemplatePreviewDtoIn extends createZodDto(DunningTemplatePreviewSchema) {}
class DunningHistoryQueryDto extends createZodDto(DunningHistoryQuerySchema) {}

const templateKind = new ParseEnumPipe(DUNNING_TEMPLATE_KINDS, {
  exceptionFactory: () =>
    new BadRequestException({ code: 'invalid_template_kind', message: 'Correo desconocido' }),
});

/** Recordatorios de impago de la suscripción. Leer: también soporte; cambiar y ejecutar: superadmin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-dunning')
export class PlatformDunningController {
  constructor(
    private readonly service: PlatformDunningService,
    private readonly history: PlatformDunningHistoryService,
  ) {}

  @Get('settings')
  getSettings(): Promise<PlatformDunningSettingsDto> {
    return this.service.getSettings();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_dunning.settings_updated', undefined, { values: true })
  @Put('settings')
  updateSettings(@Body() body: UpdateDunningDto): Promise<PlatformDunningSettingsDto> {
    return this.service.updateSettings(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_dunning.run', undefined, { result: true })
  @Post('run')
  run(): Promise<DunningRunResultDto> {
    assertNotRecovering();
    // Lo mismo que la tarea diaria: marcar impagos, avisos, escalado y extras.
    return this.service.runDaily();
  }

  /** Lo que haría hoy la tarea diaria, sin enviar ni suspender nada. */
  @Get('preview')
  preview(): Promise<DunningPreviewDto> {
    return this.service.preview();
  }

  /** Lo que ha hecho: cada aviso con su importe, a quién y si le llegó. */
  @Get('history')
  listHistory(@Query() query: DunningHistoryQueryDto): Promise<DunningHistoryDto> {
    return this.history.list(query);
  }

  @Get('templates')
  templates(): Promise<DunningTemplatesDto> {
    return this.service.getTemplates();
  }

  /** Vista previa con datos de ejemplo (no envía ni guarda nada: también soporte). */
  @Post('templates/preview')
  @HttpCode(HttpStatus.OK)
  previewTemplate(@Body() body: DunningTemplatePreviewDtoIn): Promise<DunningTemplatePreviewDto> {
    return this.service.previewTemplate(body);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_dunning.template_updated', undefined, { values: true })
  @Put('templates/:kind')
  setTemplate(
    @Param('kind', templateKind) kind: DunningTemplateKind,
    @Body() body: DunningTemplateDto,
  ): Promise<DunningTemplatesDto> {
    return this.service.setTemplate(kind, body);
  }

  /** «Restaurar»: vuelve al texto de por defecto. */
  @RequireSuperadmin()
  @AdminAudit('admin.platform_dunning.template_restored')
  @Delete('templates/:kind')
  restoreTemplate(
    @Param('kind', templateKind) kind: DunningTemplateKind,
  ): Promise<DunningTemplatesDto> {
    return this.service.setTemplate(kind, null);
  }
}
