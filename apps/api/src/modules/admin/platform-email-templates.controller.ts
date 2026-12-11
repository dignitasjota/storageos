import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  PreviewLifecycleEmailSchema,
  type LifecycleEmailVersionDto,
  type LifecycleMapDto,
  UpdateLifecycleEmailSchema,
  type LifecycleEmailPreviewDto,
  type LifecycleEmailTemplateDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminAudit } from './admin-audit.decorator';
import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { PlatformEmailTemplatesService } from './platform-email-templates.service';
import { RequireSuperadmin } from './require-superadmin.decorator';
import { TenantLifecycleEmailsService } from './tenant-lifecycle-emails.service';

import type { Request } from 'express';

class UpdateLifecycleEmailDto extends createZodDto(UpdateLifecycleEmailSchema) {}
class PreviewLifecycleEmailDto extends createZodDto(PreviewLifecycleEmailSchema) {}

/** Textos de los correos automáticos a los tenants. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/email-templates')
export class PlatformEmailTemplatesController {
  constructor(
    private readonly templates: PlatformEmailTemplatesService,
    private readonly lifecycle: TenantLifecycleEmailsService,
  ) {}

  @Get()
  list(): Promise<LifecycleEmailTemplateDto[]> {
    return this.templates.list();
  }

  /** Qué correos salen solos, con su interruptor real y la última vez que salieron. */
  @Get('map')
  map(): Promise<LifecycleMapDto> {
    return this.templates.map();
  }

  private async tenantVars(tenantId: string | undefined) {
    if (!tenantId) return null;
    const t = await this.lifecycle.sampleVarsForTenant(tenantId);
    if (!t)
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Ese tenant no existe' });
    return t;
  }

  /** Vista previa fiel al envío (lo puede ver también soporte). */
  @Post(':code/preview')
  async preview(
    @Param('code') code: string,
    @Body() body: PreviewLifecycleEmailDto,
  ): Promise<LifecycleEmailPreviewDto> {
    return this.templates.preview(code, body, await this.tenantVars(body.tenantId));
  }

  /** «Enviarme una prueba»: solo a quien la pide, con «[Prueba]» en el asunto. */
  @AdminAudit('admin.email_template.test_sent')
  @Post(':code/test-send')
  @HttpCode(HttpStatus.OK)
  async testSend(
    @Param('code') code: string,
    @Body() body: PreviewLifecycleEmailDto,
    @CurrentSuperAdmin('sub') adminId: string,
    @Req() req: Request,
  ): Promise<{ to: string }> {
    return this.templates.sendTest(
      code,
      body,
      {
        superAdminId: adminId,
        ipAddress: req.ip ?? null,
        userAgent: req.header('user-agent') ?? null,
      },
      await this.tenantVars(body.tenantId),
    );
  }

  @Get(':code/versions')
  versions(@Param('code') code: string): Promise<LifecycleEmailVersionDto[]> {
    return this.templates.versions(code);
  }

  @Post(':code/versions/:versionId/restore')
  @RequireSuperadmin()
  @HttpCode(HttpStatus.OK)
  restore(
    @Param('code') code: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentSuperAdmin('sub') adminId: string,
    @Req() req: Request,
  ): Promise<LifecycleEmailTemplateDto[]> {
    return this.templates.restore(code, versionId, {
      superAdminId: adminId,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  // El registro de acciones lo escribe el servicio (con el texto anterior).
  @Put(':code')
  @RequireSuperadmin()
  update(
    @Param('code') code: string,
    @Body() body: UpdateLifecycleEmailDto,
    @CurrentSuperAdmin('sub') adminId: string,
    @Req() req: Request,
  ): Promise<LifecycleEmailTemplateDto[]> {
    return this.templates.update(code, body, {
      superAdminId: adminId,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  @Delete(':code')
  @RequireSuperadmin()
  reset(
    @Param('code') code: string,
    @CurrentSuperAdmin('sub') adminId: string,
    @Req() req: Request,
  ): Promise<LifecycleEmailTemplateDto[]> {
    return this.templates.reset(code, {
      superAdminId: adminId,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }
}
