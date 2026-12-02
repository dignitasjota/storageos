import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  type AdminSubdomainCheckDto,
  type AdminSubdomainSettingsDto,
  type AdminTenantSubdomainDto,
  SetSubdomainReadySchema,
  UpdateSubdomainSettingsSchema,
  type WildcardCheckResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';

import { AdminSubdomainsService } from './admin-subdomains.service';
import { AdminGuard } from './admin.guard';
import { type AuthenticatedSuperAdmin, CurrentSuperAdmin } from './current-super-admin.decorator';
import { RequireSuperadmin } from './require-superadmin.decorator';

import type { Request } from 'express';

class SetSubdomainReadyDto extends createZodDto(SetSubdomainReadySchema) {}
class UpdateSubdomainSettingsDto extends createZodDto(UpdateSubdomainSettingsSchema) {}

/**
 * Subdominios de la plataforma (SEO web D4). Leer y comprobar: cualquier rol del
 * panel. Marcar como hecho y activar el comodín: solo superadmin (son acciones
 * de infraestructura).
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/subdomains')
export class AdminSubdomainsController {
  constructor(private readonly subdomains: AdminSubdomainsService) {}

  /** Subdominios pendientes de configurar en el proxy. */
  @Get()
  list(): Promise<AdminTenantSubdomainDto[]> {
    return this.subdomains.list();
  }

  /** Ajuste «Subdominios comodín activos» y la última prueba. */
  @Get('settings')
  settings(): Promise<AdminSubdomainSettingsDto> {
    return this.subdomains.getSettings();
  }

  /**
   * Activa o apaga los subdominios comodín (§239). Declarado antes de
   * `PUT :tenantId` para que `settings` no se lea como un identificador.
   */
  @RequireSuperadmin()
  @Put('settings')
  @HttpCode(HttpStatus.OK)
  setWildcard(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdateSubdomainSettingsDto,
    @Req() req: Request,
  ): Promise<AdminSubdomainSettingsDto> {
    return this.subdomains.setWildcard(body.wildcardEnabled, {
      superAdminId: admin.sub,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }

  /**
   * Prueba el comodín con un subdominio inventado (`check-<aleatorio>`). Solo
   * superadmin: hace una petición saliente y guarda el resultado.
   */
  @RequireSuperadmin()
  @Post('wildcard-check')
  @HttpCode(HttpStatus.OK)
  checkWildcard(): Promise<WildcardCheckResultDto> {
    return this.subdomains.checkWildcard();
  }

  /** Comprueba si el subdominio responde (solo lectura). */
  @Get(':tenantId/check')
  check(@Param('tenantId', new ParseUUIDPipe()) tenantId: string): Promise<AdminSubdomainCheckDto> {
    return this.subdomains.check(tenantId);
  }

  /** Marca el subdominio como creado en el proxy (o lo vuelve a pendiente). */
  @RequireSuperadmin()
  @Put(':tenantId')
  @HttpCode(HttpStatus.OK)
  async setReady(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() body: SetSubdomainReadyDto,
    @Req() req: Request,
  ): Promise<{ ok: true }> {
    await this.subdomains.setReady(tenantId, body.ready, {
      superAdminId: admin.sub,
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return { ok: true };
  }
}
