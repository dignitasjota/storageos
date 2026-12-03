import {
  BadRequestException,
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
  RequestPlatformSepaNewAccountSchema,
  UpdatePlatformSepaSettingsSchema,
  type PlatformSepaMandateRowDto,
  type PlatformSepaSettingsDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../../common/decorators/public.decorator';
import { AdminGuard } from '../../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../../admin/super-admin-audit.service';

import { PlatformSepaMandateService } from './platform-sepa-mandate.service';
import { PlatformSepaRemittanceService } from './platform-sepa-remittance.service';
import { PlatformSepaSettingsService } from './platform-sepa-settings.service';

import type { Request } from 'express';

class UpdatePlatformSepaSettingsDto extends createZodDto(UpdatePlatformSepaSettingsSchema) {}

function meta(req: Request): { ipAddress: string | null; userAgent: string | null } {
  return { ipAddress: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
}

/** Config del acreedor SEPA de la plataforma (cuenta de cobro de Jota). Solo super admin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-sepa')
export class PlatformSepaController {
  constructor(
    private readonly settings: PlatformSepaSettingsService,
    private readonly mandates: PlatformSepaMandateService,
    private readonly remittances: PlatformSepaRemittanceService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  @Get('settings')
  getSettings(): Promise<PlatformSepaSettingsDto> {
    return this.settings.getSettings();
  }

  /** Guarda los ajustes y deja en el registro qué cambió (del IBAN, las 4 últimas cifras). */
  @RequireSuperadmin()
  @Put('settings')
  async updateSettings(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdatePlatformSepaSettingsDto,
    @Req() req: Request,
  ): Promise<PlatformSepaSettingsDto> {
    const { settings, changes } = await this.settings.updateSettings(body);
    const m = meta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.settings_updated',
      targetType: 'platform_sepa_settings',
      targetId: null,
      targetTenantId: null,
      changes,
      ipAddress: m.ipAddress,
      userAgent: m.userAgent,
    });
    return settings;
  }

  /** Mandatos de los tenants: el vigente de cada uno (o el último), con su modo de cobro. */
  @Get('mandates')
  listMandates(): Promise<PlatformSepaMandateRowDto[]> {
    return this.mandates.listMandateRows();
  }

  /** Pide al tenant que firme la domiciliación con otra cuenta (correo al tenant). */
  @RequireSuperadmin()
  @Post('tenants/:tenantId/request-new-account')
  @HttpCode(HttpStatus.OK)
  async requestNewAccount(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Body() raw: unknown,
    @Req() req: Request,
  ): Promise<{ recipients: number; requestedAt: string }> {
    // El mensaje es opcional: un POST sin cuerpo también vale.
    const parsed = RequestPlatformSepaNewAccountSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'validation_error',
        message: 'El mensaje no puede pasar de 500 caracteres',
      });
    }
    const body = parsed.data;
    const out = await this.mandates.requestNewAccount(tenantId, body.message);
    const m = meta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.new_account_requested',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: { recipients: out.recipients, message: body.message ?? null },
      ipAddress: m.ipAddress,
      userAgent: m.userAgent,
    });
    return out;
  }

  /** Vuelve a incluir en las remesas a un tenant que salió tras dos devoluciones. */
  @RequireSuperadmin()
  @Post('tenants/:tenantId/reinclude')
  @HttpCode(HttpStatus.OK)
  async reinclude(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
    @Req() req: Request,
  ): Promise<{ reincluded: true }> {
    await this.remittances.reinclude(tenantId);
    const m = meta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.tenant_reincluded',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: {},
      ipAddress: m.ipAddress,
      userAgent: m.userAgent,
    });
    return { reincluded: true };
  }
}
