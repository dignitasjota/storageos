import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { type OwnerStatementDto } from '@storageos/shared';
import ExcelJS from 'exceljs';

import { formatDateLong } from '../../common/format';
import { loadPuppeteer } from '../../common/puppeteer';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import {
  dayLabel,
  type OwnerStatementBrand,
  ownerStatementLines,
  renderOwnerStatementHtml,
} from './owner-statement-template';

// Puppeteer 25+ es ESM only → se carga con `loadPuppeteer()`.
type Browser = import('puppeteer').Browser;

const EUR_FORMAT = '#,##0.00 "€"';

/** Nombre del fichero: `liquidacion-<propietario>-<desde>_<hasta>.<ext>`. */
export function ownerStatementFileName(s: OwnerStatementDto, ext: 'pdf' | 'xlsx'): string {
  const who = s.ownerName
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `liquidacion-${who || 'propietario'}-${s.periodStart}_${s.periodEnd}.${ext}`;
}

/**
 * La liquidación al propietario en PDF y en Excel, con la marca del negocio.
 * Se genera al pedirla (no se guarda): la liquidación guardada ya lleva la foto
 * de las cifras y del detalle.
 */
@Injectable()
export class OwnerStatementDocumentsService implements OnModuleDestroy {
  private readonly logger = new Logger(OwnerStatementDocumentsService.name);
  private browserPromise: Promise<Browser> | null = null;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.browserPromise) {
      try {
        const b = await this.browserPromise;
        await b.close();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Nombre, datos fiscales, color y logo del negocio. El logo solo si está
   * subido (se lee del almacén y va dentro del fichero; nunca se descarga una
   * dirección ajena).
   */
  async brand(tenantId: string): Promise<OwnerStatementBrand & { timezone: string }> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        name: true,
        timezone: true,
        taxId: true,
        billingLegalName: true,
        billingAddress: true,
        billingCity: true,
        billingPostalCode: true,
        portalBrandColor: true,
        portalLogoKey: true,
      },
    });
    const color =
      t?.portalBrandColor && /^#[0-9a-f]{6}$/i.test(t.portalBrandColor) ? t.portalBrandColor : null;
    let logoDataUri: string | null = null;
    if (t?.portalLogoKey && t.portalLogoKey.startsWith(`${tenantId}/`)) {
      try {
        const bytes = await this.files.getObject({ bucket: 'public', key: t.portalLogoKey });
        const mime = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
        if (bytes.length <= 2_000_000) {
          logoDataUri = `data:${mime};base64,${bytes.toString('base64')}`;
        }
      } catch {
        logoDataUri = null;
      }
    }
    const place = [t?.billingPostalCode, t?.billingCity].filter(Boolean).join(' ');
    const address = [t?.billingAddress, place].filter(Boolean).join(', ') || null;
    return {
      name: t?.name ?? '',
      legalName: t?.billingLegalName ?? null,
      taxId: t?.taxId ?? null,
      address,
      color,
      logoDataUri,
      timezone: t?.timezone ?? 'Europe/Madrid',
    };
  }

  async pdf(tenantId: string, s: OwnerStatementDto): Promise<Buffer> {
    const brand = await this.brand(tenantId);
    const html = renderOwnerStatementHtml({
      brand,
      statement: s,
      generatedAtLabel: formatDateLong(new Date(), brand.timezone),
      draft: s.id === null,
    });
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    try {
      await page.setContent(html, { waitUntil: 'load' });
      return Buffer.from(
        await page.pdf({
          format: 'A4',
          margin: { top: '16mm', bottom: '16mm', left: '16mm', right: '16mm' },
          printBackground: true,
        }),
      );
    } finally {
      await page.close();
    }
  }

  async xlsx(tenantId: string, s: OwnerStatementDto): Promise<Buffer> {
    const brand = await this.brand(tenantId);
    const wb = new ExcelJS.Workbook();
    wb.creator = brand.name;
    wb.created = new Date();

    const summary = wb.addWorksheet('Liquidación');
    summary.columns = [{ width: 48 }, { width: 18 }];
    summary.addRow([brand.name]).font = { bold: true, size: 14 };
    summary.addRow([
      `Liquidación al propietario · ${dayLabel(s.periodStart)} – ${dayLabel(s.periodEnd)}`,
    ]);
    if (s.id === null) summary.addRow(['Vista previa (sin guardar)']);
    summary.addRow([]);
    summary.addRow(['Propietario', s.ownerName]);
    summary.addRow(['NIF', s.ownerTaxId]);
    if (s.ownerIbanLast4) summary.addRow(['Cuenta terminada en', s.ownerIbanLast4]);
    summary.addRow([]);
    for (const l of ownerStatementLines(s)) {
      const row = summary.addRow([l.label, l.amount]);
      row.getCell(2).numFmt = EUR_FORMAT;
      if (l.total) row.font = { bold: true };
    }
    summary.addRow([]);
    if (s.withholding > 0) {
      summary
        .addRow(['IRPF retenido por los inquilinos (informativo)', s.withholding])
        .getCell(2).numFmt = EUR_FORMAT;
    }
    if (s.pending > 0) {
      summary.addRow(['Pendiente de cobro hoy (informativo)', s.pending]).getCell(2).numFmt =
        EUR_FORMAT;
    }
    if (s.feeInvoice) {
      summary.addRow(['Factura de los honorarios', s.feeInvoice.invoiceNumber]);
    }

    const payments = wb.addWorksheet('Cobros');
    payments.columns = [
      { header: 'Fecha', key: 'date', width: 12 },
      { header: 'Factura', key: 'invoice', width: 18 },
      { header: 'Inquilino', key: 'customer', width: 32 },
      { header: 'Trastero', key: 'unit', width: 12 },
      { header: 'Importe', key: 'amount', width: 14, style: { numFmt: EUR_FORMAT } },
      { header: 'Devuelto', key: 'refunded', width: 14, style: { numFmt: EUR_FORMAT } },
    ];
    payments.getRow(1).font = { bold: true };
    for (const p of s.payments) {
      payments.addRow({
        date: dayLabel(p.date),
        invoice: p.invoiceNumber ?? '',
        customer: p.customerName,
        unit: p.unitCode ?? '',
        amount: p.amount,
        refunded: p.refunded,
      });
    }

    const expenses = wb.addWorksheet('Gastos');
    expenses.columns = [
      { header: 'Fecha', key: 'date', width: 12 },
      { header: 'Concepto', key: 'description', width: 40 },
      { header: 'Local', key: 'facility', width: 24 },
      { header: 'Importe', key: 'amount', width: 14, style: { numFmt: EUR_FORMAT } },
    ];
    expenses.getRow(1).font = { bold: true };
    for (const e of s.expenseLines) {
      expenses.addRow({
        date: dayLabel(e.date),
        description: e.description,
        facility: e.facilityName ?? '',
        amount: e.amount,
      });
    }

    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  private async getBrowser(): Promise<Browser> {
    if (!this.browserPromise) this.browserPromise = this.launchBrowser();
    try {
      const b = await this.browserPromise;
      if (b.connected) return b;
    } catch (err) {
      this.logger.warn(`Browser reset: ${(err as Error).message}`);
    }
    this.browserPromise = this.launchBrowser();
    return this.browserPromise;
  }

  private async launchBrowser(): Promise<Browser> {
    const puppeteer = await loadPuppeteer();
    return puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
  }
}
