import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  LegalSlugEnum,
  RemindLegalAcceptanceSchema,
  type LegalAcceptancesDto,
  type LegalCoherenceIssueDto,
  type LegalReminderResultDto,
  type LegalSlug,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit, AdminAuditRead } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { PlatformLegalAcceptancesService } from './platform-legal-acceptances.service';
import { RequireSuperadmin } from './require-superadmin.decorator';

class RemindDto extends createZodDto(RemindLegalAcceptanceSchema) {}

function parseSlug(slug: string): LegalSlug {
  const parsed = LegalSlugEnum.safeParse(slug);
  if (!parsed.success) {
    throw new BadRequestException({ code: 'invalid_legal_slug', message: 'Documento no válido' });
  }
  return parsed.data;
}

/** Aceptaciones de los textos legales de la plataforma (panel super admin). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform')
export class PlatformLegalAcceptancesController {
  constructor(private readonly service: PlatformLegalAcceptancesService) {}

  @Get('legal-coherence')
  coherence(): Promise<LegalCoherenceIssueDto[]> {
    return this.service.coherence();
  }

  @AdminAuditRead('admin.platform.legal_acceptances_viewed', undefined, { once: true })
  @Get('legal/:slug/versions/:id/acceptances')
  acceptances(
    @Param('slug') slug: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<LegalAcceptancesDto> {
    return this.service.acceptances(parseSlug(slug), id);
  }

  @AdminAuditRead('admin.platform.legal_acceptances_exported')
  @Get('legal/:slug/versions/:id/acceptances/export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="aceptaciones.csv"')
  export(
    @Param('slug') slug: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<string> {
    return this.service.exportCsv(parseSlug(slug), id);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform.legal_reminded')
  @Post('legal/:slug/versions/:id/remind')
  @HttpCode(HttpStatus.OK)
  remind(
    @Param('slug') slug: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RemindDto,
  ): Promise<LegalReminderResultDto> {
    return this.service.remind(parseSlug(slug), id, body);
  }
}
