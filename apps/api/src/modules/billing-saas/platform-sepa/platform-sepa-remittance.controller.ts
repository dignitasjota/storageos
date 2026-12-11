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
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  BouncePlatformSepaRemittanceItemSchema,
  ConfirmPlatformSepaRemittanceSchema,
  CreatePlatformSepaRemittanceSchema,
  PlatformSepaBankResponseSchema,
  RemovePlatformSepaRemittanceItemSchema,
  type PlatformSepaBankResponsePreviewDto,
  type PlatformSepaBankResponseResultDto,
  type PlatformSepaRemittanceDto,
  type PlatformSepaRemittancePreviewDto,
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

import { PlatformSepaRemittanceService } from './platform-sepa-remittance.service';

import type { Request } from 'express';

class CreatePlatformSepaRemittanceDto extends createZodDto(CreatePlatformSepaRemittanceSchema) {}
class BouncePlatformSepaRemittanceItemDto extends createZodDto(
  BouncePlatformSepaRemittanceItemSchema,
) {}
class RemovePlatformSepaRemittanceItemDto extends createZodDto(
  RemovePlatformSepaRemittanceItemSchema,
) {}
class PlatformSepaBankResponseDto extends createZodDto(PlatformSepaBankResponseSchema) {}

function extractMeta(req: Request): { ipAddress: string | null; userAgent: string | null } {
  return { ipAddress: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
}

/**
 * Remesas SEPA de plataforma (domiciliación de la cuota de los tenants en
 * modo 'sepa'). Solo super admin — espejo de `/sepa/remittances` del tenant
 * pero la línea es tenant+periodo, no factura.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-sepa/remittances')
export class PlatformSepaRemittanceController {
  constructor(
    private readonly remittances: PlatformSepaRemittanceService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  /** Vista previa: solo lee (no caduca mandatos ni recalcula nada). */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(): Promise<PlatformSepaRemittancePreviewDto> {
    return this.remittances.previewRemittance();
  }

  /**
   * Respuesta del banco (pain.002): qué adeudos rechaza o devuelve y por qué,
   * sin tocar nada (vista previa antes de aplicar).
   */
  @RequireSuperadmin()
  @Post('bank-response/preview')
  @HttpCode(HttpStatus.OK)
  bankResponsePreview(
    @Body() body: PlatformSepaBankResponseDto,
  ): Promise<PlatformSepaBankResponsePreviewDto> {
    return this.remittances.previewBankResponse(body.content);
  }

  /** Aplica la respuesta del banco (y, si se pide, confirma la remesa con lo aceptado). */
  @RequireSuperadmin()
  @Post('bank-response')
  @HttpCode(HttpStatus.OK)
  async bankResponse(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: PlatformSepaBankResponseDto,
    @Req() req: Request,
  ): Promise<PlatformSepaBankResponseResultDto> {
    const out = await this.remittances.applyBankResponse(body.content, {
      ...(body.confirmAccepted ? { confirmAccepted: true } : {}),
    });
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.bank_response_applied',
      targetType: 'platform_sepa_remittance',
      targetId: null,
      targetTenantId: null,
      changes: {
        filename: body.filename ?? null,
        rejected: out.rejected,
        returned: out.returned,
        accepted: out.accepted,
        unmatched: out.unmatched.length,
        confirmed: out.confirmed,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return out;
  }

  @Get()
  list(): Promise<PlatformSepaRemittanceDto[]> {
    return this.remittances.listRemittances();
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformSepaRemittanceDto> {
    return this.remittances.getRemittance(id);
  }

  @RequireSuperadmin()
  @Post()
  async create(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Body() body: CreatePlatformSepaRemittanceDto,
    @Req() req: Request,
  ): Promise<PlatformSepaRemittanceDto> {
    const dto = await this.remittances.createRemittance({ superAdminId: admin.sub, input: body });
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.remittance_created',
      targetType: 'platform_sepa_remittance',
      targetId: dto.id,
      targetTenantId: null,
      changes: { name: dto.name, itemCount: dto.itemCount, total: dto.total },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return dto;
  }

  /**
   * Fichero de la remesa: lleva los IBAN completos de todos los tenants y el de
   * la plataforma, así que solo para superadmin y queda en el registro.
   */
  @RequireSuperadmin()
  @Get(':id/xml')
  async getXml(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<{ filename: string; xml: string }> {
    const file = await this.remittances.getXml(id);
    const meta = extractMeta(req);
    await this.audit.recordRequired({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.remittance_file_downloaded',
      targetType: 'platform_sepa_remittance',
      targetId: id,
      targetTenantId: null,
      changes: { filename: file.filename },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return file;
  }

  /** Cancela una remesa sin confirmar: sus adeudos vuelven a poder domiciliarse. */
  @RequireSuperadmin()
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<PlatformSepaRemittanceDto> {
    const dto = await this.remittances.cancelRemittance(id);
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.remittance_cancelled',
      targetType: 'platform_sepa_remittance',
      targetId: id,
      targetTenantId: null,
      changes: { itemCount: dto.itemCount },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return dto;
  }

  /** Reenvía los preavisos que no salieron (remesa aún sin confirmar). */
  @RequireSuperadmin()
  @Post(':id/prenotices/retry')
  @HttpCode(HttpStatus.OK)
  async retryPrenotices(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<{ sent: number; failed: number; noEmail: number }> {
    const out = await this.remittances.retryPrenotices(id);
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.prenotices_resent',
      targetType: 'platform_sepa_remittance',
      targetId: id,
      targetTenantId: null,
      changes: out,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return out;
  }

  @RequireSuperadmin()
  @Post(':id/confirm')
  @HttpCode(HttpStatus.OK)
  async confirm(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() req: Request,
  ): Promise<PlatformSepaRemittanceDto> {
    // El cuerpo es opcional (confirmar sin rechazados): se valida a mano porque
    // un DTO de Zod rechaza un POST sin cuerpo.
    const parsed = ConfirmPlatformSepaRemittanceSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'validation_error',
        message: 'Los adeudos rechazados no son válidos',
      });
    }
    const body = parsed.data;
    const dto = await this.remittances.confirmRemittance(id, body);
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.remittance_confirmed',
      targetType: 'platform_sepa_remittance',
      targetId: id,
      targetTenantId: null,
      changes: {
        itemCount: dto.itemCount,
        total: dto.total,
        collected: dto.collectedCount,
        rejected: body.rejectedItemIds?.length ?? 0,
        skipped: dto.skipped?.length ?? 0,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return dto;
  }
}

/** Acciones sobre un item de remesa individual (devoluciones bancarias). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/platform-sepa/remittance-items')
export class PlatformSepaRemittanceItemController {
  constructor(
    private readonly remittances: PlatformSepaRemittanceService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  /** El banco devolvió un adeudo ya cobrado (R-transaction). */
  @RequireSuperadmin()
  @Post(':id/bounce')
  @HttpCode(HttpStatus.OK)
  async bounce(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: BouncePlatformSepaRemittanceItemDto,
    @Req() req: Request,
  ): Promise<{ bounced: true }> {
    const { tenantId } = await this.remittances.markBounced(
      id,
      body.reason,
      body.returnCode ?? null,
    );
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.item_bounced',
      targetType: 'platform_sepa_remittance_item',
      targetId: id,
      targetTenantId: tenantId,
      changes: { reason: body.reason ?? null },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return { bounced: true };
  }

  /** Quita un adeudo de una remesa sin confirmar (se genera otro fichero). */
  @RequireSuperadmin()
  @Post(':id/remove')
  @HttpCode(HttpStatus.OK)
  async remove(
    @CurrentSuperAdmin() admin: AuthenticatedSuperAdmin,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RemovePlatformSepaRemittanceItemDto,
    @Req() req: Request,
  ): Promise<PlatformSepaRemittanceDto> {
    const dto = await this.remittances.removeItem(id, body.reason);
    const meta = extractMeta(req);
    await this.audit.record({
      superAdminId: admin.sub,
      action: 'admin.platform_sepa.item_removed',
      targetType: 'platform_sepa_remittance_item',
      targetId: id,
      targetTenantId: dto.items?.find((i) => i.id === id)?.tenantId ?? null,
      changes: { reason: body.reason },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    return dto;
  }
}
