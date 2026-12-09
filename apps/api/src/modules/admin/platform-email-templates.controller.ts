import { Body, Controller, Delete, Get, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import {
  PreviewLifecycleEmailSchema,
  UpdateLifecycleEmailSchema,
  type LifecycleEmailPreviewDto,
  type LifecycleEmailTemplateDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminGuard } from './admin.guard';
import { CurrentSuperAdmin } from './current-super-admin.decorator';
import { PlatformEmailTemplatesService } from './platform-email-templates.service';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Request } from 'express';

class UpdateLifecycleEmailDto extends createZodDto(UpdateLifecycleEmailSchema) {}
class PreviewLifecycleEmailDto extends createZodDto(PreviewLifecycleEmailSchema) {}

/** Textos de los correos automáticos a los tenants. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/email-templates')
export class PlatformEmailTemplatesController {
  constructor(private readonly templates: PlatformEmailTemplatesService) {}

  @Get()
  list(): Promise<LifecycleEmailTemplateDto[]> {
    return this.templates.list();
  }

  /** Vista previa fiel al envío (lo puede ver también soporte). */
  @Post(':code/preview')
  preview(
    @Param('code') code: string,
    @Body() body: PreviewLifecycleEmailDto,
  ): LifecycleEmailPreviewDto {
    return this.templates.preview(code, body);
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
