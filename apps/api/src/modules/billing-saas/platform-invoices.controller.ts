import {
  BadRequestException,
  Query,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ACCOUNTANT_DEPOSIT_COLUMNS,
  ACCOUNTANT_EXPENSE_COLUMNS,
  ACCOUNTANT_INVOICE_COLUMNS,
  ACCOUNTANT_LEGACY_BALANCE_COLUMNS,
  ACCOUNTANT_PAYMENT_COLUMNS,
  AccountantExportQuerySchema,
  IssuePlatformInvoiceSchema,
  RectifyPlatformInvoiceSchema,
  ResolvePlatformHoldedReviewSchema,
  UpdatePlatformHoldedSettingsSchema,
  type HoldedSeriesListDto,
  type HoldedTestResultDto,
  type PlatformHoldedReviewItemDto,
  type PlatformHoldedSettingsDto,
  toAccountantCsv,
  UpdatePlatformBillingSettingsSchema,
  type PlatformBillingSettingsDto,
  type PlatformInvoiceDto,
  type PlatformInvoiceResendDto,
  type PlatformInvoicesPdfRepairDto,
  type PlatformInvoicesReviewDto,
  type FiscalDataRequestResultDto,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { Public } from '../../common/decorators/public.decorator';
import { todayInTimezone } from '../../common/format';
import { AdminAudit, AdminAuditRead } from '../admin/admin-audit.decorator';
import { AdminGuard } from '../admin/admin.guard';
import { RequireSuperadmin } from '../admin/require-superadmin.decorator';

import { AccountantExportService } from './accountant-export.service';
import { FiscalDataRequestService } from './fiscal-data-request.service';
import { PlatformHoldedService } from './platform-holded.service';
import { PlatformInvoicesService } from './platform-invoices.service';

import type { Response } from 'express';

class UpdateSettingsDto extends createZodDto(UpdatePlatformBillingSettingsSchema) {}
class IssueDto extends createZodDto(IssuePlatformInvoiceSchema) {}
class RectifyDto extends createZodDto(RectifyPlatformInvoiceSchema) {}
class UpdateHoldedDto extends createZodDto(UpdatePlatformHoldedSettingsSchema) {}
class ResolveHoldedReviewDto extends createZodDto(ResolvePlatformHoldedReviewSchema) {}
class SubstituteOwnDto extends createZodDto(
  z.object({ reason: z.string().trim().min(3, 'Indica el motivo').max(500) }),
) {}

/** Facturación del SaaS (TrasterOS → tenant). Solo super admin. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class PlatformInvoicesController {
  constructor(
    private readonly service: PlatformInvoicesService,
    private readonly accountant: AccountantExportService,
    private readonly holded: PlatformHoldedService,
    private readonly fiscalData: FiscalDataRequestService,
  ) {}

  // ---- copia contable en Holded (desactivada hasta contratarlo) ----

  @Get('platform-billing/holded')
  getHolded(): Promise<PlatformHoldedSettingsDto> {
    return this.holded.getSettings();
  }

  @AdminAudit('admin.platform_holded.settings_updated')
  @Put('platform-billing/holded')
  @RequireSuperadmin()
  updateHolded(@Body() body: UpdateHoldedDto): Promise<PlatformHoldedSettingsDto> {
    return this.holded.updateSettings(body);
  }

  @Get('platform-billing/holded/series')
  @RequireSuperadmin()
  holdedSeries(): Promise<HoldedSeriesListDto> {
    return this.holded.listSeries();
  }

  @AdminAudit('admin.platform_holded.tested', undefined, { result: true })
  @Post('platform-billing/holded/test')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  testHolded(): Promise<HoldedTestResultDto> {
    return this.holded.test();
  }

  @AdminAudit('admin.platform_holded.backfilled', undefined, { result: true })
  @Post('platform-billing/holded/backfill')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  backfillHolded(): Promise<{ synced: number }> {
    return this.holded.backfill();
  }

  @Get('platform-billing/holded/review')
  holdedReview(): Promise<PlatformHoldedReviewItemDto[]> {
    return this.holded.listReview();
  }

  @AdminAudit('admin.platform_holded.review_resolved', undefined, { values: true })
  @Post('platform-billing/holded/review/:invoiceId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireSuperadmin()
  resolveHoldedReview(
    @Param('invoiceId', new ParseUUIDPipe()) invoiceId: string,
    @Body() body: ResolveHoldedReviewDto,
  ): Promise<void> {
    return this.holded.resolveReview(invoiceId, body);
  }

  @Get('platform-billing/settings')
  getSettings(): Promise<PlatformBillingSettingsDto> {
    return this.service.getSettings();
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_billing.settings_updated')
  @Put('platform-billing/settings')
  updateSettings(@Body() body: UpdateSettingsDto): Promise<PlatformBillingSettingsDto> {
    return this.service.updateSettings(body);
  }

  @Get('tenants/:id/platform-invoices')
  listForTenant(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformInvoiceDto[]> {
    return this.service.listForTenant(id);
  }

  /**
   * Lo que hay que revisar: cobros sin factura (con el motivo), abonos
   * pendientes y facturas sin PDF. Antes de las rutas `:id`.
   */
  @Get('platform-invoices/review')
  review(): Promise<PlatformInvoicesReviewDto> {
    return this.service.review();
  }

  /**
   * «Pedir datos»: correo al propietario con el enlace a sus datos de
   * facturación (como mucho uno cada 3 días por tenant).
   */
  @Post('platform-invoices/request-fiscal-data/:tenantId')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  @AdminAudit('admin.billing.fiscal_data_requested', 'tenant', { result: true })
  requestFiscalData(
    @Param('tenantId', new ParseUUIDPipe()) tenantId: string,
  ): Promise<FiscalDataRequestResultDto> {
    return this.fiscalData.request(tenantId);
  }

  /** Genera los PDF que faltan (por tandas de 50; idempotente). */
  @Post('platform-invoices/generate-missing-pdfs')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  @AdminAudit('admin.platform_invoice.pdfs_generated')
  generateMissingPdfs(): Promise<PlatformInvoicesPdfRepairDto> {
    return this.service.generateMissingPdfs();
  }

  /** Todas las facturas SaaS (para el export contable). Antes de las rutas `:id`. */
  @Get('platform-invoices')
  listAll(@Query('from') from?: string, @Query('to') to?: string): Promise<PlatformInvoiceDto[]> {
    return this.service.listAll(from, to);
  }

  /**
   * Export contable (CSV) de las facturas SaaS de un año, para la asesoría.
   * Dato sensible → solo el rol `superadmin`. Devuelve el CSV directamente
   * (`@Res()`), con BOM UTF-8 y separador `;` para Excel es-ES.
   */
  @AdminAuditRead('admin.platform_invoice.exported', undefined, { before: true })
  @Get('platform-billing/export')
  @RequireSuperadmin()
  async exportInvoices(@Res() res: Response, @Query('year') year?: string): Promise<void> {
    const parsed = Number.parseInt(year ?? '', 10);
    // Sin año, el de hoy en Madrid (el mismo con que se numeran las facturas).
    const current = todayInTimezone('Europe/Madrid').getUTCFullYear();
    const y = Number.isInteger(parsed) && parsed >= 2020 && parsed <= 2100 ? parsed : current;
    const csv = await this.service.exportCsvForYear(y);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="facturas-saas-${y}.csv"`);
    res.send(csv);
  }

  /**
   * Exportación para la asesoría: facturas emitidas y cobros de la SL en un
   * rango, con las suscripciones y el negocio propio juntos. `format=json`
   * (vista previa), `csv` (una tabla por fichero, según `kind`) o `xlsx` (dos hojas).
   */
  @AdminAuditRead('admin.platform_invoice.accountant_exported', undefined, { before: true })
  @Get('platform-billing/accountant-export')
  @RequireSuperadmin()
  async accountantExport(
    @Res() res: Response,
    @Query() query: Record<string, string>,
  ): Promise<void> {
    const parsed = AccountantExportQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_range',
        message: 'Indica el periodo (desde y hasta)',
      });
    }
    const { from, to, format, kind } = parsed.data;
    const dto = await this.accountant.build(from, to);
    if (format === 'json') {
      res.json(dto);
      return;
    }
    const name = `asesoria-${from}-a-${to}`;
    if (format === 'xlsx') {
      const buf = await this.accountant.toXlsx(dto);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
      res.send(buf);
      return;
    }
    const csv =
      kind === 'payments'
        ? toAccountantCsv(ACCOUNTANT_PAYMENT_COLUMNS, dto.payments)
        : kind === 'deposits'
          ? toAccountantCsv(ACCOUNTANT_DEPOSIT_COLUMNS, dto.deposits)
          : kind === 'expenses'
            ? toAccountantCsv(ACCOUNTANT_EXPENSE_COLUMNS, dto.expenses)
            : kind === 'legacy_balances'
              ? toAccountantCsv(ACCOUNTANT_LEGACY_BALANCE_COLUMNS, dto.legacyBalances)
              : toAccountantCsv(ACCOUNTANT_INVOICE_COLUMNS, dto.invoices);
    const suffix = {
      invoices: 'facturas',
      payments: 'cobros',
      deposits: 'fianzas',
      expenses: 'gastos',
      legacy_balances: 'saldos-anteriores',
    }[kind];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${suffix}.csv"`);
    res.send(csv);
  }

  @RequireSuperadmin()
  @AdminAudit('admin.platform_invoice.issued', undefined, { values: true, result: true })
  @Post('platform-invoices/issue')
  issue(@Body() body: IssueDto): Promise<PlatformInvoiceDto> {
    return this.service.issueForPayment(body.paymentId);
  }

  /** Rectificativa de una factura de suscripción (sustitución o abono). */
  @Post('platform-invoices/:id/rectify')
  @RequireSuperadmin()
  @AdminAudit('admin.platform_invoice.rectified', undefined, { values: true, result: true })
  rectify(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: RectifyDto,
  ): Promise<PlatformInvoiceDto> {
    return this.service.rectify(id, body);
  }

  @AdminAuditRead('admin.platform_invoice.pdf_downloaded', 'platform_invoice')
  @Get('platform-invoices/:id/pdf')
  pdf(@Param('id', new ParseUUIDPipe()) id: string): Promise<{ url: string }> {
    return this.service.getPdfUrl(id);
  }

  /** Genera (o vuelve a generar) el PDF de una factura. */
  @Post('platform-invoices/:id/pdf')
  @HttpCode(HttpStatus.OK)
  @AdminAudit('admin.platform_invoice.pdf_generated')
  async regeneratePdf(@Param('id', new ParseUUIDPipe()) id: string): Promise<{ url: string }> {
    await this.service.ensurePdf(id, true);
    return this.service.getPdfUrl(id);
  }

  /** Reintenta el abono pendiente de una factura (dinero devuelto sin rectificativa). */
  @Post('platform-invoices/:id/retry-credit')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  @AdminAudit('admin.platform_invoice.credit_retried')
  retryCredit(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformInvoiceDto> {
    return this.service.retryPendingCredit(id);
  }

  /** «Corregir datos» de una factura emitida por el negocio propio (sustitución). */
  @Post('platform-invoices/:id/substitute')
  @HttpCode(HttpStatus.OK)
  @RequireSuperadmin()
  @AdminAudit('admin.platform_invoice.substituted', undefined, { values: true, result: true })
  substitute(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SubstituteOwnDto,
  ): Promise<PlatformInvoiceDto> {
    return this.service.substituteOwnTenant(id, body.reason);
  }

  /** Reenvía la factura al email de facturación actual del tenant; dice a quién. */
  @AdminAudit('admin.platform_invoice.resent')
  @Post('platform-invoices/:id/resend')
  @HttpCode(HttpStatus.OK)
  resend(@Param('id', new ParseUUIDPipe()) id: string): Promise<PlatformInvoiceResendDto> {
    return this.service.resend(id);
  }
}
