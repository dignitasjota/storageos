import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  IssueOwnerFeeInvoiceSchema,
  OwnerStatementPeriodSchema,
  type OwnerStatementDto,
  SaveOwnerStatementSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CompanyWideGuard } from '../../common/guards/company-wide.guard';

import { OwnerFeeInvoiceService } from './owner-fee-invoice.service';
import {
  OwnerStatementDocumentsService,
  ownerStatementFileName,
} from './owner-statement-documents.service';
import { OwnerStatementsService } from './owner-statements.service';

import type { RequestMeta } from '../auth/auth.service';
import type { Request } from 'express';

class PeriodQueryDto extends createZodDto(OwnerStatementPeriodSchema) {}
class SaveStatementDto extends createZodDto(SaveOwnerStatementSchema) {}
class IssueFeeInvoiceDto extends createZodDto(IssueOwnerFeeInvoiceSchema) {}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

function pdfFile(pdf: Buffer, s: OwnerStatementDto): StreamableFile {
  return new StreamableFile(pdf, {
    type: 'application/pdf',
    disposition: `attachment; filename="${ownerStatementFileName(s, 'pdf')}"`,
  });
}

function xlsxFile(xlsx: Buffer, s: OwnerStatementDto): StreamableFile {
  return new StreamableFile(xlsx, {
    type: XLSX_TYPE,
    disposition: `attachment; filename="${ownerStatementFileName(s, 'xlsx')}"`,
  });
}

/** Liquidaciones al propietario (plan Administrador). */
@Controller('owners/:ownerId/statements')
@RequireFeature('multi_owner')
// Mezcla cobros y gastos de todos los locales del propietario.
@UseGuards(CompanyWideGuard)
export class OwnerStatementsController {
  constructor(
    private readonly service: OwnerStatementsService,
    private readonly documents: OwnerStatementDocumentsService,
    private readonly feeInvoices: OwnerFeeInvoiceService,
  ) {}

  /** Vista previa del periodo (sin guardar). */
  @RequirePermission('invoices:manage')
  @Get('preview')
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Query() q: PeriodQueryDto,
  ): Promise<OwnerStatementDto> {
    return this.service.compute(user.tenantId, ownerId, q.from, q.to);
  }

  /** Vista previa del periodo en PDF (sin guardar). */
  @RequirePermission('invoices:manage')
  @Get('preview/pdf')
  async previewPdf(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Query() q: PeriodQueryDto,
  ): Promise<StreamableFile> {
    const s = await this.service.compute(user.tenantId, ownerId, q.from, q.to);
    return pdfFile(await this.documents.pdf(user.tenantId, s), s);
  }

  /** Vista previa del periodo en Excel (sin guardar). */
  @RequirePermission('invoices:manage')
  @Get('preview/xlsx')
  async previewXlsx(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Query() q: PeriodQueryDto,
  ): Promise<StreamableFile> {
    const s = await this.service.compute(user.tenantId, ownerId, q.from, q.to);
    return xlsxFile(await this.documents.xlsx(user.tenantId, s), s);
  }

  /** Una liquidación guardada en PDF (tal y como se guardó). */
  @RequirePermission('invoices:manage')
  @Get(':statementId/pdf')
  async pdf(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Param('statementId', new ParseUUIDPipe()) statementId: string,
  ): Promise<StreamableFile> {
    const s = await this.service.findSaved(user.tenantId, ownerId, statementId);
    return pdfFile(await this.documents.pdf(user.tenantId, s), s);
  }

  /** Una liquidación guardada en Excel (tal y como se guardó). */
  @RequirePermission('invoices:manage')
  @Get(':statementId/xlsx')
  async xlsx(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Param('statementId', new ParseUUIDPipe()) statementId: string,
  ): Promise<StreamableFile> {
    const s = await this.service.findSaved(user.tenantId, ownerId, statementId);
    return xlsxFile(await this.documents.xlsx(user.tenantId, s), s);
  }

  /**
   * Factura de los honorarios del negocio al propietario (una por liquidación;
   * 409 si ya la tiene). Queda cobrada: se descontó de lo transferido.
   */
  @RequirePermission('invoices:manage')
  @Post(':statementId/fee-invoice')
  feeInvoice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Param('statementId', new ParseUUIDPipe()) statementId: string,
    @Body() body: IssueFeeInvoiceDto,
    @Req() req: Request,
  ): Promise<OwnerStatementDto> {
    return this.feeInvoices.issue({
      tenantId: user.tenantId,
      userId: user.sub,
      ownerId,
      statementId,
      notify: body.notify,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('invoices:manage')
  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
  ): Promise<OwnerStatementDto[]> {
    return this.service.list(user.tenantId, ownerId);
  }

  /** Guarda la liquidación del periodo y, por defecto, se la envía por email. */
  @RequirePermission('invoices:manage')
  @Post()
  save(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ownerId', new ParseUUIDPipe()) ownerId: string,
    @Body() body: SaveStatementDto,
  ): Promise<OwnerStatementDto> {
    return this.service.save({
      tenantId: user.tenantId,
      userId: user.sub,
      ownerId,
      from: body.from,
      to: body.to,
      send: body.send,
    });
  }
}
