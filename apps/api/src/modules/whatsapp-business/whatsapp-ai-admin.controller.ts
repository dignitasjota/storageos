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
  type AdminTenantWhatsappAiDto,
  type PlatformWhatsappAiDto,
  UpdateAdminTenantWhatsappAiSchema,
  UpdatePlatformWhatsappAiSchema,
  type WhatsappAiTestResultDto,
  TestWhatsappAiSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { Public } from '../../common/decorators/public.decorator';
import { AdminGuard } from '../admin/admin.guard';
import {
  type AuthenticatedSuperAdmin,
  CurrentSuperAdmin,
} from '../admin/current-super-admin.decorator';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';

import { WhatsappAssistantService } from './whatsapp-assistant.service';

import type { Request } from 'express';

class UpdatePlatformWhatsappAiBody extends createZodDto(UpdatePlatformWhatsappAiSchema) {}
class UpdateAdminTenantWhatsappAiBody extends createZodDto(UpdateAdminTenantWhatsappAiSchema) {}

/**
 * IA del asistente de WhatsApp (panel admin): la de la plataforma y el modo de
 * cada tenant. Leer: super admin y soporte; cambiar: rol superadmin.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class WhatsappAiAdminController {
  constructor(
    private readonly assistant: WhatsappAssistantService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  @Get('whatsapp-ai')
  get(): Promise<PlatformWhatsappAiDto> {
    return this.assistant.getPlatform();
  }

  @RequireSuperadmin()
  @Put('whatsapp-ai')
  async update(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: UpdatePlatformWhatsappAiBody,
    @Req() req: Request,
  ): Promise<PlatformWhatsappAiDto> {
    const before = await this.assistant.platformSnapshot();
    const result = await this.assistant.updatePlatform(body);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.whatsapp_ai.updated',
      targetType: 'PlatformWhatsappAiSettings',
      changes: {
        enabled: result.enabled,
        provider: result.provider,
        model: result.model,
        baseUrl: result.baseUrl,
        monthlyReplyLimit: result.monthlyReplyLimit,
        keyChanged: body.apiKey !== undefined,
        ...(body.removeKey ? { keyRemoved: true } : {}),
        before,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }

  @RequireSuperadmin()
  @Post('whatsapp-ai/test')
  @HttpCode(HttpStatus.OK)
  async test(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() raw: unknown,
    @Req() req: Request,
  ): Promise<WhatsappAiTestResultDto> {
    // A mano: se admite sin cuerpo (probar lo guardado).
    const parsed = TestWhatsappAiSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'validation_failed',
        message: parsed.error.issues[0]?.message ?? 'Datos no válidos',
      });
    }
    const body = parsed.data;
    const result = await this.assistant.testPlatform(body);
    // Probar manda la clave a un servidor: queda a cuál.
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.whatsapp_ai.tested',
      targetType: 'PlatformWhatsappAiSettings',
      changes: {
        ...(body.provider ? { provider: body.provider } : {}),
        ...(body.model ? { model: body.model } : {}),
        ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}),
        writtenKey: body.apiKey !== undefined,
        ok: result.ok,
      },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }

  @Get('tenants/:id/whatsapp-ai')
  getTenant(@Param('id', ParseUUIDPipe) id: string): Promise<AdminTenantWhatsappAiDto> {
    return this.assistant.getForAdmin(id);
  }

  @RequireSuperadmin()
  @Put('tenants/:id/whatsapp-ai')
  async updateTenant(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateAdminTenantWhatsappAiBody,
    @Req() req: Request,
  ): Promise<AdminTenantWhatsappAiDto> {
    const { aiMode, aiMonthlyLimit } = await this.assistant.getForAdmin(id);
    const result = await this.assistant.updateForAdmin(id, body);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.tenant.whatsapp_ai_changed',
      targetType: 'Tenant',
      targetId: id,
      targetTenantId: id,
      changes: { ...body, before: { aiMode, aiMonthlyLimit } },
      ipAddress: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return result;
  }
}
