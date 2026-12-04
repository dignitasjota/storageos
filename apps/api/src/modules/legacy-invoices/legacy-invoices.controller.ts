import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  type CustomerLegacyInvoicesDto,
  type ImportFormat,
  type ImportPreviewDto,
  type ImportTemplateDto,
  ImportTemplateQuerySchema,
  type LegacyInvoiceBalancesResultDto,
  type LegacyInvoiceBatchDto,
  LegacyInvoicesImportCommitSchema,
  type LegacyInvoicesImportCommitDto,
  LegacyInvoicesImportPreviewSchema,
  type LegacyPendingInvoiceDto,
  type PortalLegacyInvoiceDto,
  type UndoLegacyInvoiceBatchResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import { CustomerScopeGuard } from '../../common/customer-scope';
import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { assertWholeBusiness } from '../../common/facility-scope';
import { resolveImportCsv } from '../imports/import-engine';
import { PortalService } from '../portal/portal.service';

import { LegacyInvoicesImportService } from './legacy-invoices-import.service';
import { LegacyInvoicesService } from './legacy-invoices.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Request } from 'express';

class PreviewBody extends createZodDto(LegacyInvoicesImportPreviewSchema) {}
class CommitBody extends createZodDto(LegacyInvoicesImportCommitSchema) {}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return { ...(ua ? { userAgent: ua } : {}), ...(ip ? { ipAddress: ip } : {}) };
}

/** Importador «Histórico de facturación» (mismas rutas que el resto de importadores). */
@Controller('imports/legacy-invoices')
export class LegacyInvoicesImportController {
  constructor(
    private readonly importer: LegacyInvoicesImportService,
    private readonly legacy: LegacyInvoicesService,
  ) {}

  /** Plantilla en CSV y, con `?format=xlsx`, también en Excel. */
  @Get('template')
  async template(@Query('format') format?: string): Promise<ImportTemplateDto> {
    const parsed = ImportTemplateQuerySchema.safeParse({ format: format ?? undefined });
    const csv = this.importer.template();
    return parsed.success && parsed.data.format === 'xlsx'
      ? { csv, xlsx: await this.importer.templateXlsx() }
      : { csv };
  }

  @RequirePermission('imports:manage')
  @Post('preview')
  async preview(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: PreviewBody,
  ): Promise<ImportPreviewDto> {
    assertWholeBusiness(user.facilityScope);
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.importer.preview(user.tenantId, csv, {
      sourceSystem: body.sourceSystem ?? body.source,
      columnMap: body.columnMap ?? null,
    });
  }

  @RequirePermission('imports:manage')
  @Post('commit')
  async commit(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: CommitBody,
    @Req() req: Request,
  ): Promise<LegacyInvoicesImportCommitDto> {
    assertWholeBusiness(user.facilityScope);
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    const meta = extractMeta(req);
    const result = await this.importer.commit({
      tenantId: user.tenantId,
      userId: user.sub,
      csv,
      onDuplicate: body.onDuplicate,
      sourceSystem: body.sourceSystem ?? body.source,
      fileName: body.fileName,
      columnMap: body.columnMap ?? null,
      meta,
    });
    if (!body.createBalances || !result.batchId) return result;
    // Crear el saldo de las pendientes también es cobrar deuda: hace falta invoices:manage.
    if (!user.permissions?.includes('invoices:manage')) {
      return { ...result, balances: null };
    }
    const balances = await this.legacy.createBalancesForBatch({
      tenantId: user.tenantId,
      userId: user.sub,
      batchId: result.batchId,
      meta,
    });
    return { ...result, balances };
  }
}

/** Importaciones del histórico: lista y deshacer. Solo quien ve todo el negocio. */
@Controller('legacy-invoices')
export class LegacyInvoicesController {
  constructor(private readonly legacy: LegacyInvoicesService) {}

  @RequirePermission('invoices:read')
  @Get('batches')
  async batches(@CurrentUser() user: AuthenticatedUser): Promise<LegacyInvoiceBatchDto[]> {
    assertWholeBusiness(user.facilityScope);
    return this.legacy.listBatches(user.tenantId);
  }

  /** Facturas pendientes de un lote sin su saldo creado (para crear los saldos). */
  @RequirePermission('imports:manage')
  @Get('batches/:id/pending')
  async pending(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<LegacyPendingInvoiceDto[]> {
    assertWholeBusiness(user.facilityScope);
    return this.legacy.pendingInBatch(user.tenantId, id);
  }

  /** Crea el saldo anterior de las facturas pendientes del lote que aún no lo tengan. */
  @RequirePermission('imports:manage', 'invoices:manage')
  @Post('batches/:id/balances')
  async createBalances(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<LegacyInvoiceBalancesResultDto> {
    assertWholeBusiness(user.facilityScope);
    return this.legacy.createBalancesForBatch({
      tenantId: user.tenantId,
      userId: user.sub,
      batchId: id,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('imports:manage')
  @Delete('batches/:id')
  async undo(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<UndoLegacyInvoiceBatchResultDto> {
    assertWholeBusiness(user.facilityScope);
    return this.legacy.undoBatch({
      tenantId: user.tenantId,
      batchId: id,
      userId: user.sub,
      meta: extractMeta(req),
    });
  }
}

/** Facturas del sistema anterior en la ficha del inquilino (solo consulta). */
@Controller('customers/:customerId/legacy-invoices')
@UseGuards(CustomerScopeGuard)
export class CustomerLegacyInvoicesController {
  constructor(private readonly legacy: LegacyInvoicesService) {}

  @RequirePermission('invoices:read')
  @Get()
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('customerId', ParseUUIDPipe) customerId: string,
  ): Promise<CustomerLegacyInvoicesDto> {
    return this.legacy.listForCustomer(user.tenantId, customerId);
  }
}

/** El inquilino ve sus facturas del sistema anterior en su área de clientes. */
@Controller('portal/me/legacy-invoices')
export class PortalLegacyInvoicesController {
  constructor(
    private readonly portal: PortalService,
    private readonly legacy: LegacyInvoicesService,
  ) {}

  @Public()
  @Get()
  async list(@Req() req: Request): Promise<PortalLegacyInvoiceDto[]> {
    const auth = req.header('authorization');
    if (!auth?.startsWith('Bearer ')) {
      throw new UnauthorizedException({
        code: 'portal_token_required',
        message: 'Token requerido',
      });
    }
    const { customerId, tenantId } = await this.portal.verifyPortalToken(
      auth.slice('Bearer '.length),
    );
    return this.legacy.listForPortal(tenantId, customerId);
  }
}
