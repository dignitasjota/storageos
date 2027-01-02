import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  type ImportColumnMappingSavedDto,
  type ImportCommitDto,
  ImportCommitSchema,
  type ImportPreviewDto,
  ImportPreviewSchema,
  type ImportTemplateDto,
  type ImportUndoResultDto,
  ImportTemplateQuerySchema,
  type LegacyBalanceImportCommitDto,
  type LegacyBalanceImportDto,
  LegacyBalancesCommitSchema,
  LegacyBalancesPreviewSchema,
  type LegacyBalanceUndoResultDto,
  LEGACY_BALANCES_IMPORT_FIELDS,
  SetInvoiceRemindersSchema,
} from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';
import { RequireFeature } from '../../common/decorators/require-feature.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { assertAllFacilities } from '../../common/facility-scope';
import { InvoicesService } from '../billing/invoices.service';

import { BlogPostsImportService } from './blog-posts-import.service';
import { ContractsImportService } from './contracts-import.service';
import { ExpensesImportService } from './expenses-import.service';
import { ImportBatchesService } from './import-batches.service';
import { ImportColumnMappingsService } from './import-column-mappings.service';
import { resolveImportCsv } from './import-engine';
import { ImportsService } from './imports.service';
import { LeadsImportService } from './leads-import.service';
import { LegacyBalancesImportService } from './legacy-balances-import.service';
import { SepaMandatesImportService } from './sepa-mandates-import.service';
import { UnitsImportService } from './units-import.service';

import type { RequestMeta } from '../auth/auth.service';
import type { ImportFormat } from '@storageos/shared';
import type { Request } from 'express';

class ImportPreviewBody extends createZodDto(ImportPreviewSchema) {}
class ImportCommitBody extends createZodDto(ImportCommitSchema) {}
class LegacyBalancesPreviewBody extends createZodDto(LegacyBalancesPreviewSchema) {}
class LegacyBalancesCommitBody extends createZodDto(LegacyBalancesCommitSchema) {}
class SetRemindersBody extends createZodDto(SetInvoiceRemindersSchema) {}

/** Plantilla en CSV y, con `?format=xlsx`, también en Excel. */
async function template(
  format: unknown,
  csv: () => string,
  xlsx: () => Promise<string>,
): Promise<ImportTemplateDto> {
  const parsed = ImportTemplateQuerySchema.safeParse({ format: format ?? undefined });
  const wantsXlsx = parsed.success && parsed.data.format === 'xlsx';
  return wantsXlsx ? { csv: csv(), xlsx: await xlsx() } : { csv: csv() };
}

function extractMeta(req: Request): RequestMeta {
  const ua = req.header('user-agent');
  const ip = req.ip;
  return {
    ...(ua ? { userAgent: ua } : {}),
    ...(ip ? { ipAddress: ip } : {}),
  };
}

@Controller('imports')
export class ImportsController {
  constructor(
    private readonly imports: ImportsService,
    private readonly unitsImport: UnitsImportService,
    private readonly contractsImport: ContractsImportService,
    private readonly sepaMandatesImport: SepaMandatesImportService,
    private readonly expensesImport: ExpensesImportService,
    private readonly leadsImport: LeadsImportService,
    private readonly columnMappings: ImportColumnMappingsService,
    private readonly legacyBalancesImport: LegacyBalancesImportService,
    private readonly invoices: InvoicesService,
    private readonly blogImport: BlogPostsImportService,
    private readonly batches: ImportBatchesService,
  ) {}

  // ------------------------ Relaciones de columnas --------------------------

  @RequirePermission('imports:manage')
  @Get('column-mappings')
  listColumnMappings(
    @CurrentUser() user: AuthenticatedUser,
    @Query('importer') importer?: string,
  ): Promise<ImportColumnMappingSavedDto[]> {
    return this.columnMappings.list(user.tenantId, importer || undefined);
  }

  @RequirePermission('imports:manage')
  @Delete('column-mappings/:id')
  @HttpCode(204)
  async removeColumnMapping(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    await this.columnMappings.remove(user.tenantId, id);
  }

  // ----------------------------- Inquilinos --------------------------------

  @Get('customers/template')
  customersTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.imports.customersTemplate(),
      () => this.imports.customersTemplateXlsx(),
    );
  }

  @RequirePermission('imports:manage')
  @Post('customers/preview')
  async previewCustomers(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.warnRepeated(
      user.tenantId,
      'customers',
      csv,
      await this.imports.previewCustomers(user.tenantId, csv, body.columnMap ?? null),
    );
  }

  @RequirePermission('imports:manage')
  @Post('customers/commit')
  async commitCustomers(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
    @Req() req: Request,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.record(
      user,
      'customers',
      csv,
      await this.imports.commitCustomers({
        tenantId: user.tenantId,
        userId: user.sub,
        meta: extractMeta(req),
        csv,
        onDuplicate: body.onDuplicate,
        columnMap: body.columnMap ?? null,
      }),
    );
  }

  // ------------------------------ Trasteros --------------------------------

  @Get('units/template')
  unitsTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.unitsImport.template(),
      () => this.unitsImport.templateXlsx(),
    );
  }

  @RequirePermission('imports:manage')
  @Post('units/preview')
  async previewUnits(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.warnRepeated(
      user.tenantId,
      'units',
      csv,
      await this.unitsImport.preview(user.tenantId, csv, body.columnMap ?? null),
    );
  }

  @RequirePermission('imports:manage')
  @Post('units/commit')
  async commitUnits(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
    @Req() req: Request,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.record(
      user,
      'units',
      csv,
      await this.unitsImport.commit({
        tenantId: user.tenantId,
        userId: user.sub,
        meta: extractMeta(req),
        csv,
        onDuplicate: body.onDuplicate,
        columnMap: body.columnMap ?? null,
      }),
    );
  }

  // ------------------------------ Contratos --------------------------------

  @Get('contracts/template')
  contractsTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.contractsImport.template(),
      () => this.contractsImport.templateXlsx(),
    );
  }

  @RequirePermission('imports:manage')
  @Post('contracts/preview')
  async previewContracts(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.warnRepeated(
      user.tenantId,
      'contracts',
      csv,
      await this.contractsImport.preview(user.tenantId, csv, body.columnMap ?? null),
    );
  }

  @RequirePermission('imports:manage')
  @Post('contracts/commit')
  async commitContracts(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
    @Req() req: Request,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.record(
      user,
      'contracts',
      csv,
      await this.contractsImport.commit({
        tenantId: user.tenantId,
        userId: user.sub,
        meta: extractMeta(req),
        csv,
        onDuplicate: body.onDuplicate,
        columnMap: body.columnMap ?? null,
      }),
    );
  }

  // ---------------------------- Mandatos SEPA ------------------------------

  @RequireFeature('sepa')
  @Get('sepa-mandates/template')
  sepaMandatesTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.sepaMandatesImport.template(),
      () => this.sepaMandatesImport.templateXlsx(),
    );
  }

  @RequireFeature('sepa')
  @RequirePermission('imports:manage')
  @Post('sepa-mandates/preview')
  async previewSepaMandates(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.sepaMandatesImport.preview(user.tenantId, csv, body.columnMap ?? null);
  }

  @RequireFeature('sepa')
  @RequirePermission('imports:manage')
  @Post('sepa-mandates/commit')
  async commitSepaMandates(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.sepaMandatesImport.commit({
      tenantId: user.tenantId,
      csv,
      onDuplicate: body.onDuplicate,
      columnMap: body.columnMap ?? null,
    });
  }

  // ---------------------------- Gastos ------------------------------------

  @Get('expenses/template')
  expensesTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.expensesImport.template(),
      () => this.expensesImport.templateXlsx(),
    );
  }

  @RequirePermission('imports:manage', 'expenses:manage')
  @Post('expenses/preview')
  async previewExpenses(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.warnRepeated(
      user.tenantId,
      'expenses',
      csv,
      await this.expensesImport.preview(user.tenantId, csv, body.columnMap ?? null),
    );
  }

  @RequirePermission('imports:manage', 'expenses:manage')
  @Post('expenses/commit')
  async commitExpenses(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.record(
      user,
      'expenses',
      csv,
      await this.expensesImport.commit({
        tenantId: user.tenantId,
        userId: user.sub,
        csv,
        onDuplicate: body.onDuplicate,
        columnMap: body.columnMap ?? null,
      }),
    );
  }

  // ---------------------------- Contactos ---------------------------------

  @Get('leads/template')
  leadsTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.leadsImport.template(),
      () => this.leadsImport.templateXlsx(),
    );
  }

  @RequirePermission('imports:manage', 'leads:write')
  @Post('leads/preview')
  async previewLeads(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.warnRepeated(
      user.tenantId,
      'leads',
      csv,
      await this.leadsImport.preview(user.tenantId, csv, body.columnMap ?? null),
    );
  }

  @RequirePermission('imports:manage', 'leads:write')
  @Post('leads/commit')
  async commitLeads(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.batches.record(
      user,
      'leads',
      csv,
      await this.leadsImport.commit({
        tenantId: user.tenantId,
        csv,
        onDuplicate: body.onDuplicate,
        columnMap: body.columnMap ?? null,
      }),
    );
  }

  // -------------------------- Entradas del blog -----------------------------
  // Web Premium. Entran en borrador y sin portada; las repetidas se saltan.

  @RequireFeature('web_premium')
  @Get('blog-posts/template')
  blogPostsTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.blogImport.template(),
      () => this.blogImport.templateXlsx(),
    );
  }

  @RequireFeature('web_premium')
  @RequirePermission('imports:manage', 'settings:manage')
  @Post('blog-posts/preview')
  async previewBlogPosts(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportPreviewBody,
  ): Promise<ImportPreviewDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.blogImport.preview(user.tenantId, csv, body.columnMap ?? null);
  }

  @RequireFeature('web_premium')
  @RequirePermission('imports:manage', 'settings:manage')
  @Post('blog-posts/commit')
  async commitBlogPosts(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: ImportCommitBody,
  ): Promise<ImportCommitDto> {
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.blogImport.commit({
      tenantId: user.tenantId,
      userId: user.sub,
      csv,
      columnMap: body.columnMap ?? null,
    });
  }

  // ------------------- Saldos pendientes del sistema anterior -------------------

  @Get('legacy-balances/template')
  legacyBalancesTemplate(@Query('format') format?: string): Promise<ImportTemplateDto> {
    return template(
      format,
      () => this.legacyBalancesImport.template(),
      () => this.legacyBalancesImport.templateXlsx(),
    );
  }

  @Get('legacy-balances/fields')
  legacyBalancesFields(): { fields: typeof LEGACY_BALANCES_IMPORT_FIELDS } {
    return { fields: LEGACY_BALANCES_IMPORT_FIELDS };
  }

  @RequirePermission('imports:manage', 'invoices:manage')
  @Post('legacy-balances/preview')
  async previewLegacyBalances(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: LegacyBalancesPreviewBody,
  ): Promise<ImportPreviewDto> {
    // Saldos de cualquier inquilino del negocio: solo quien ve todos los locales.
    assertAllFacilities(user.facilityScope ?? null);
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.legacyBalancesImport.preview(user.tenantId, csv, {
      source: body.source,
      columnMap: body.columnMap ?? null,
    });
  }

  @RequirePermission('imports:manage', 'invoices:manage')
  @Post('legacy-balances/commit')
  async commitLegacyBalances(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: LegacyBalancesCommitBody,
    @Req() req: Request,
  ): Promise<LegacyBalanceImportCommitDto> {
    // Saldos de cualquier inquilino del negocio: solo quien ve todos los locales.
    assertAllFacilities(user.facilityScope ?? null);
    const csv = await resolveImportCsv(body.csv, body.format as ImportFormat);
    return this.legacyBalancesImport.commit({
      tenantId: user.tenantId,
      userId: user.sub,
      csv,
      onDuplicate: body.onDuplicate,
      ...(body.source ? { source: body.source } : {}),
      columnMap: body.columnMap ?? null,
      meta: extractMeta(req),
    });
  }

  @RequirePermission('invoices:read')
  @Get('legacy-balances')
  listLegacyBalanceImports(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<LegacyBalanceImportDto[]> {
    assertAllFacilities(user.facilityScope ?? null);
    return this.legacyBalancesImport.listImports(user.tenantId);
  }

  @RequirePermission('imports:manage', 'invoices:manage')
  @Post('legacy-balances/:importId/undo')
  undoLegacyBalances(
    @CurrentUser() user: AuthenticatedUser,
    @Param('importId', new ParseUUIDPipe()) importId: string,
    @Req() req: Request,
  ): Promise<LegacyBalanceUndoResultDto> {
    // Saldos de cualquier inquilino del negocio: solo quien ve todos los locales.
    assertAllFacilities(user.facilityScope ?? null);
    return this.legacyBalancesImport.undo({
      tenantId: user.tenantId,
      userId: user.sub,
      importId,
      meta: extractMeta(req),
    });
  }

  /** Activa (o pausa) los recordatorios de todos los saldos de un lote. */
  @RequirePermission('invoices:manage')
  @Post('legacy-balances/:importId/reminders')
  setLegacyBalanceReminders(
    @CurrentUser() user: AuthenticatedUser,
    @Param('importId', new ParseUUIDPipe()) importId: string,
    @Body() body: SetRemindersBody,
    @Req() req: Request,
  ): Promise<{ updated: number }> {
    return this.invoices.setLegacyReminders({
      tenantId: user.tenantId,
      userId: user.sub,
      enabled: body.enabled,
      importId,
      facilityScope: user.facilityScope ?? null,
      meta: extractMeta(req),
    });
  }

  // ------------------------------- Deshacer --------------------------------

  @RequirePermission('imports:manage')
  @Post('batches/:id/undo')
  @HttpCode(200)
  undoBatch(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ): Promise<ImportUndoResultDto> {
    return this.batches.undo(user, id, extractMeta(req));
  }
}
