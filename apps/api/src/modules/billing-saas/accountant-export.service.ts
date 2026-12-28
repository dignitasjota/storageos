import { BadRequestException, Injectable } from '@nestjs/common';
import {
  ACCOUNTANT_DEPOSIT_COLUMNS,
  ACCOUNTANT_EXPENSE_COLUMNS,
  ACCOUNTANT_INVOICE_COLUMNS,
  ACCOUNTANT_LEGACY_BALANCE_COLUMNS,
  ACCOUNTANT_PAYMENT_COLUMNS,
  defaultTaxCategory,
  withoutActivity,
  type AccountantDepositRow,
  type AccountantExpenseRow,
  type AccountantExportDto,
  type AccountantExportWarning,
  type AccountantInvoiceRow,
  type AccountantLegacyBalanceRow,
  type AccountantPaymentRow,
  type InvoiceTaxCategory,
  EXPENSE_PAYMENT_METHOD_LABELS,
  NON_CASH_PAYMENT_METHODS,
  expenseCategoryLabel,
  type ExpensePaymentMethod,
} from '@storageos/shared';
import ExcelJS from 'exceljs';

import { zonedDayStart, zonedNextDayStart } from '../../common/format';
import { netWithholding } from '../../common/net-withholding';
import { rectifiedStatusLabel } from '../billing/rectified-status';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { ownerExpenseWhere } from '../fiscal/fiscal.service';

const round2 = (n: number): number => Math.round(n * 100) / 100;
const ddmmyyyy = (d: Date): string =>
  `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
/** Fecha de una columna con hora (cobro, devolución…) en hora de España. */
const ddmmyyyyAt = (d: Date): string =>
  new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(d);
const oneLine = (s: string | null): string | null =>
  s ? s.replace(/\s*\n\s*/g, ', ').trim() || null : null;

const STATUS_LABELS: Record<string, string> = {
  issued: 'Emitida',
  rectified: 'Sustituida',
  paid: 'Cobrada',
  overdue: 'Vencida',
  cancelled: 'Anulada',
  refunded: 'Reembolsada',
  partially_refunded: 'Reembolsada parcialmente',
};

const METHOD_LABELS: Record<string, string> = {
  card: 'Tarjeta',
  stripe: 'Tarjeta (Stripe)',
  sepa_debit: 'Domiciliación SEPA',
  sepa: 'Domiciliación SEPA',
  bank_transfer: 'Transferencia',
  cash: 'Efectivo',
  bizum: 'Bizum',
  deposit: 'Fianza aplicada',
  paypal: 'PayPal',
  other: 'Otro',
};

/**
 * Exportación para la asesoría de la SL: facturas emitidas y cobros de un
 * periodo, juntando las suscripciones que cobra a los tenants y su propio
 * negocio de trasteros (el tenant marcado como «negocio propio»).
 */
@Injectable()
export class AccountantExportService {
  constructor(private readonly admin: PrismaAdminService) {}

  async build(from: string, to: string): Promise<AccountantExportDto> {
    const { fromD, toD, fromT, toT } = this.range(from, to);
    const settings = await this.admin.platformBillingSettings.findFirst({
      include: { ownTenant: { select: { id: true, name: true } } },
    });
    const own = settings?.ownTenant ?? null;

    const invoices: AccountantInvoiceRow[] = [];
    const payments: AccountantPaymentRow[] = [];
    const deposits: AccountantDepositRow[] = [];
    const expenses: AccountantExpenseRow[] = [];
    const legacyBalances: AccountantLegacyBalanceRow[] = [];
    const warnings: AccountantExportWarning[] = [];

    await this.addSubscriptionInvoices(fromT, toT, invoices, warnings);
    await this.addSubscriptionPayments(fromT, toT, payments);
    if (own) {
      await this.addOwnInvoices(own.id, fromD, toD, invoices, warnings);
      await this.addOwnPayments(own.id, fromT, toT, payments);
      await this.addDeposits(own.id, fromT, toT, deposits);
      await this.addExpenses(own.id, fromD, toD, expenses);
      await this.addLegacyBalances(own.id, fromT, toT, legacyBalances);
    }
    return this.sorted({
      from,
      to,
      ownBusinessName: own?.name ?? null,
      invoices,
      payments,
      deposits,
      expenses,
      legacyBalances,
      warnings,
    });
  }

  /**
   * Exportación para la asesoría de UN tenant: sus facturas emitidas (por tipo
   * de IVA), sus cobros y sus fianzas, con los avisos de facturas sin NIF o
   * domicilio del cliente.
   */
  /**
   * Exportación del tenant. Con propietarios (plan Administrador), una por
   * emisor: `ownerId` null = lo del propio negocio; un id = lo de ese propietario.
   */
  async buildForTenant(
    tenantId: string,
    from: string,
    to: string,
    ownerId: string | null = null,
  ): Promise<AccountantExportDto> {
    const { fromD, toD, fromT, toT } = this.range(from, to);
    const tenant = ownerId
      ? {
          name: (
            await this.admin.owner.findFirstOrThrow({
              where: { id: ownerId, tenantId },
              select: { legalName: true },
            })
          ).legalName,
        }
      : await this.admin.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { name: true },
        });
    const invoices: AccountantInvoiceRow[] = [];
    const payments: AccountantPaymentRow[] = [];
    const deposits: AccountantDepositRow[] = [];
    const expenses: AccountantExpenseRow[] = [];
    const legacyBalances: AccountantLegacyBalanceRow[] = [];
    const warnings: AccountantExportWarning[] = [];
    await this.addOwnInvoices(tenantId, fromD, toD, invoices, warnings, ownerId);
    await this.addOwnPayments(tenantId, fromT, toT, payments, ownerId);
    await this.addDeposits(tenantId, fromT, toT, deposits, ownerId);
    await this.addExpenses(tenantId, fromD, toD, expenses, ownerId);
    await this.addLegacyBalances(tenantId, fromT, toT, legacyBalances, ownerId);
    return this.sorted({
      from,
      to,
      ownBusinessName: tenant.name,
      invoices,
      payments,
      deposits,
      expenses,
      legacyBalances,
      warnings,
    });
  }

  /**
   * `fromD`/`toD` para columnas DATE (fecha de factura); `fromT`/`toT` para las
   * que llevan hora (cobros, emisión de las de suscripción): días en hora de
   * España, para que un cobro de las 00:30 del día 1 no caiga en el mes anterior.
   */
  private range(from: string, to: string): { fromD: Date; toD: Date; fromT: Date; toT: Date } {
    const fromD = new Date(`${from}T00:00:00.000Z`);
    const toD = new Date(`${to}T23:59:59.999Z`);
    if (Number.isNaN(fromD.getTime()) || Number.isNaN(toD.getTime()) || fromD > toD) {
      throw new BadRequestException({ code: 'invalid_range', message: 'Rango de fechas inválido' });
    }
    const fromT = zonedDayStart(from);
    const toT = new Date(zonedNextDayStart(to).getTime() - 1);
    return { fromD, toD, fromT, toT };
  }

  private sorted(dto: AccountantExportDto): AccountantExportDto {
    const byDate = (a: string, b: string) =>
      a.split('/').reverse().join('').localeCompare(b.split('/').reverse().join(''));
    dto.invoices.sort(
      (a, b) => byDate(a.issueDate, b.issueDate) || a.invoiceNumber.localeCompare(b.invoiceNumber),
    );
    dto.payments.sort((a, b) => byDate(a.date, b.date));
    dto.deposits.sort((a, b) => byDate(a.date, b.date));
    dto.expenses.sort((a, b) => byDate(a.date, b.date));
    return dto;
  }

  /** Excel con hojas de facturas, cobros y fianzas (`single`: sin la columna «Actividad»). */
  async toXlsx(dto: AccountantExportDto, single = false): Promise<Buffer> {
    const cols = <T>(c: { header: string; value: (row: T) => string | number | null }[]) =>
      single ? withoutActivity(c) : c;
    const wb = new ExcelJS.Workbook();
    const addSheet = <T>(
      name: string,
      columns: { header: string; value: (row: T) => string | number | null }[],
      rows: T[],
    ) => {
      const ws = wb.addWorksheet(name);
      ws.addRow(columns.map((c) => c.header)).font = { bold: true };
      for (const row of rows) {
        const added = ws.addRow(columns.map((c) => c.value(row)));
        // Importes con dos decimales (el % de IVA se deja tal cual).
        added.eachCell((cell, col) => {
          if (typeof cell.value === 'number' && columns[col - 1]!.header !== '% IVA') {
            cell.numFmt = '#,##0.00';
          }
        });
      }
      ws.columns.forEach((col, i) => {
        col.width = Math.max(12, columns[i]!.header.length + 2);
      });
      ws.views = [{ state: 'frozen', ySplit: 1 }];
    };
    addSheet('Facturas', cols(ACCOUNTANT_INVOICE_COLUMNS), dto.invoices);
    addSheet('Cobros', cols(ACCOUNTANT_PAYMENT_COLUMNS), dto.payments);
    addSheet('Fianzas', cols(ACCOUNTANT_DEPOSIT_COLUMNS), dto.deposits);
    if (dto.expenses.length > 0 || single) {
      addSheet('Gastos', ACCOUNTANT_EXPENSE_COLUMNS, dto.expenses);
    }
    if (dto.legacyBalances.length > 0) {
      addSheet('Saldos anteriores', cols(ACCOUNTANT_LEGACY_BALANCE_COLUMNS), dto.legacyBalances);
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  private async addSubscriptionInvoices(
    fromD: Date,
    toD: Date,
    out: AccountantInvoiceRow[],
    warnings: AccountantExportWarning[],
  ): Promise<void> {
    const rows = await this.admin.platformInvoice.findMany({
      // Las emitidas por el negocio propio ya salen con sus facturas (sin duplicar).
      where: { issuedAt: { gte: fromD, lte: toD }, invoiceId: null },
      include: {
        lines: true,
        rectifiesInvoice: {
          select: {
            fullNumber: true,
            lines: true,
            baseAmount: true,
            taxAmount: true,
            taxRate: true,
          },
        },
        rectifications: {
          where: { correctionMethod: 'substitution' },
          select: { fullNumber: true },
        },
      },
      orderBy: [{ issuedAt: 'asc' }, { createdAt: 'asc' }, { number: 'asc' }],
    });
    const byRateOf = (inv: {
      lines: { taxRate: unknown; baseAmount: unknown; taxAmount: unknown }[];
      taxRate: unknown;
      baseAmount: unknown;
      taxAmount: unknown;
    }) => {
      const map = new Map<number, { base: number; vat: number }>();
      const src =
        inv.lines.length > 0
          ? inv.lines
          : [{ taxRate: inv.taxRate, baseAmount: inv.baseAmount, taxAmount: inv.taxAmount }];
      for (const l of src) {
        const rate = Number(l.taxRate);
        const prev = map.get(rate) ?? { base: 0, vat: 0 };
        map.set(rate, {
          base: prev.base + Number(l.baseAmount),
          vat: prev.vat + Number(l.taxAmount),
        });
      }
      return map;
    };
    for (const inv of rows) {
      // Regla común del neto: una sustitutiva cuenta solo la diferencia con la
      // sustituida (con los mismos importes, cero); la sustituida ya contó en su fecha.
      const replaced = inv.correctionMethod === 'substitution' ? inv.rectifiesInvoice : null;
      const byRate = byRateOf(inv);
      if (replaced) {
        for (const [rate, v] of byRateOf({ ...replaced, lines: replaced.lines })) {
          const prev = byRate.get(rate) ?? { base: 0, vat: 0 };
          byRate.set(rate, { base: prev.base - v.base, vat: prev.vat - v.vat });
        }
      }
      const substitutedBy = inv.rectifications[0]?.fullNumber ?? null;
      const status =
        inv.status === 'rectified' || substitutedBy
          ? `Sustituida por ${substitutedBy ?? 'una rectificativa'}`
          : inv.status === 'cancelled'
            ? 'Abonada'
            : (STATUS_LABELS[inv.status] ?? inv.status);
      const invoiceTotal = round2(
        Number(inv.total) -
          (replaced ? Number(replaced.baseAmount) + Number(replaced.taxAmount) : 0),
      );
      for (const [rate, v] of byRate) {
        out.push({
          source: 'subscriptions',
          invoiceNumber: inv.fullNumber,
          issueDate: ddmmyyyyAt(inv.issuedAt),
          invoiceType: inv.invoiceType,
          rectifies: inv.rectifiesInvoice?.fullNumber ?? null,
          customerNif: inv.tenantTaxId,
          customerName: inv.tenantName,
          customerAddress: oneLine(inv.tenantAddress),
          taxRate: rate,
          // Las cuotas de la suscripción siempre llevan IVA.
          taxCategory: defaultTaxCategory(rate),
          base: round2(v.base),
          vat: round2(v.vat),
          lineTotal: round2(v.base + v.vat),
          invoiceTotal,
          withholding: 0,
          status,
        });
      }
      const missing = [
        ...(inv.tenantTaxId ? [] : ['NIF']),
        ...(inv.tenantAddress ? [] : ['Domicilio']),
      ];
      // Un abono no necesita los datos (son los de la factura que abona).
      if (missing.length > 0 && inv.correctionMethod !== 'differences' && !substitutedBy) {
        warnings.push({ invoiceNumber: inv.fullNumber, source: 'subscriptions', missing });
      }
    }
  }

  /**
   * Cobros de la suscripción del periodo, como los del negocio propio: el cobro
   * en su fecha y, si se devolvió (en todo o en parte) o se anuló, la salida en
   * negativo en la suya. Antes un cobro devuelto desaparecía (también de
   * periodos ya enviados a la asesoría).
   */
  private async addSubscriptionPayments(
    fromD: Date,
    toD: Date,
    out: AccountantPaymentRow[],
  ): Promise<void> {
    const rows = await this.admin.tenantSubscriptionPayment.findMany({
      where: {
        // Facturado por el negocio propio: su cobro ya sale con sus facturas.
        ownTenantInvoice: { is: null },
        amount: { gt: 0 },
        OR: [
          {
            status: { in: ['paid', 'partially_refunded', 'refunded', 'voided'] },
            paidAt: { gte: fromD, lte: toD },
          },
          { refundedAt: { gte: fromD, lte: toD }, refundedAmount: { gt: 0 } },
          { voidedAt: { gte: fromD, lte: toD } },
        ],
      },
      include: {
        invoice: { select: { fullNumber: true } },
        tenant: { select: { name: true, billingLegalName: true, taxId: true } },
      },
    });
    for (const p of rows) {
      const base = {
        source: 'subscriptions' as const,
        invoiceNumber: p.invoice?.fullNumber ?? null,
        customerNif: p.tenant.taxId,
        customerName: p.tenant.billingLegalName?.trim() || p.tenant.name,
        method: METHOD_LABELS[p.provider] ?? p.provider,
        reference: p.externalId,
      };
      if (p.paidAt && p.paidAt >= fromD && p.paidAt <= toD) {
        out.push({ ...base, date: ddmmyyyyAt(p.paidAt), amount: round2(Number(p.amount)) });
      }
      const refunded = Number(p.refundedAmount);
      if (p.refundedAt && p.refundedAt >= fromD && p.refundedAt <= toD && refunded > 0) {
        out.push({
          ...base,
          date: ddmmyyyyAt(p.refundedAt),
          amount: -round2(refunded),
          method: `Devolución (${base.method})`,
        });
      }
      // Pago anulado (registrado por error): sale lo que quedaba sin devolver.
      if (p.status === 'voided' && p.voidedAt && p.voidedAt >= fromD && p.voidedAt <= toD) {
        const left = round2(Number(p.amount) - refunded);
        if (left > 0) {
          out.push({
            ...base,
            date: ddmmyyyyAt(p.voidedAt),
            amount: -left,
            method: `Anulado (${base.method})`,
          });
        }
      }
    }
  }

  private async addOwnInvoices(
    tenantId: string,
    fromD: Date,
    toD: Date,
    out: AccountantInvoiceRow[],
    warnings: AccountantExportWarning[],
    ownerId: string | null = null,
  ): Promise<void> {
    const rows = await this.admin.invoice.findMany({
      where: {
        tenantId,
        ownerId,
        deletedAt: null,
        status: { not: 'draft' },
        // Un borrador anulado sin llegar a emitirse (p. ej. el primer pago de una
        // reserva que caducó) no es una factura: no tiene número.
        NOT: { invoiceNumber: { startsWith: 'DRAFT-' } },
        kind: 'invoice', // los justificantes de fianza no son facturas
        issueDate: { gte: fromD, lte: toD },
      },
      select: {
        invoiceNumber: true,
        issueDate: true,
        invoiceType: true,
        status: true,
        total: true,
        withholdingAmount: true,
        correctionMethod: true,
        customerNameSnapshot: true,
        customerTaxIdSnapshot: true,
        customerAddressSnapshot: true,
        rectifiesInvoice: {
          select: {
            invoiceNumber: true,
            total: true,
            withholdingAmount: true,
            withholdingPct: true,
            items: { select: { taxRate: true, taxCategory: true, taxAmount: true, total: true } },
          },
        },
        // Sus rectificativas emitidas: dicen si está anulada o sustituida.
        rectifiedBy: {
          where: { deletedAt: null, status: { notIn: ['draft', 'cancelled'] } },
          select: { invoiceNumber: true, correctionMethod: true },
        },
        customer: {
          select: {
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
            documentNumber: true,
            address: true,
            city: true,
            postalCode: true,
          },
        },
        items: { select: { taxRate: true, taxCategory: true, taxAmount: true, total: true } },
      },
      orderBy: [{ issueDate: 'asc' }, { invoiceNumber: 'asc' }],
    });
    for (const inv of rows) {
      const c = inv.customer;
      // Datos del cliente al emitir (las anteriores a guardarlos, los de la ficha).
      const frozen = inv.customerNameSnapshot !== null;
      const name = frozen
        ? inv.customerNameSnapshot!
        : c
          ? c.customerType === 'business'
            ? (c.companyName ?? 'Empresa')
            : [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Cliente'
          : 'Cliente sin identificar (factura simplificada)';
      const nif = frozen ? inv.customerTaxIdSnapshot : (c?.documentNumber ?? null);
      const address = frozen
        ? inv.customerAddressSnapshot
        : c?.address
          ? [c.address, [c.postalCode, c.city].filter(Boolean).join(' ')].filter(Boolean).join(', ')
          : null;
      // Anulada por error: no cuenta (no está en el libro de IVA), pero sale con
      // importe 0 para que el hueco en la numeración quede explicado.
      if (inv.status === 'cancelled') {
        out.push({
          source: 'own_business',
          withholding: 0,
          invoiceNumber: inv.invoiceNumber,
          issueDate: ddmmyyyy(inv.issueDate ?? fromD),
          invoiceType: inv.invoiceType,
          rectifies: inv.rectifiesInvoice?.invoiceNumber ?? null,
          customerNif: nif,
          customerName: name,
          customerAddress: address,
          taxRate: Number(inv.items[0]?.taxRate ?? 0),
          taxCategory: (inv.items[0]?.taxCategory ?? 'S1') as InvoiceTaxCategory,
          base: 0,
          vat: 0,
          lineTotal: 0,
          invoiceTotal: 0,
          status: 'Anulada por error',
        });
        continue;
      }
      // Una sustitutiva cuenta solo la diferencia con la factura que sustituye.
      const replaced = inv.correctionMethod === 'by_substitution' ? inv.rectifiesInvoice : null;
      // Por tipo y tipo fiscal (exenta y no sujeta, ambas al 0 %, van aparte).
      const byRate = new Map<
        string,
        { rate: number; taxCategory: InvoiceTaxCategory; base: number; vat: number }
      >();
      for (const [items, sign] of [
        [inv.items, 1],
        [replaced?.items ?? [], -1],
      ] as const) {
        for (const item of items) {
          const rate = Number(item.taxRate);
          const taxCategory = item.taxCategory as InvoiceTaxCategory;
          const key = `${rate}|${taxCategory}`;
          const prev = byRate.get(key) ?? { rate, taxCategory, base: 0, vat: 0 };
          prev.base += sign * (Number(item.total) - Number(item.taxAmount));
          prev.vat += sign * Number(item.taxAmount);
          byRate.set(key, prev);
        }
      }
      // Neta como la base: lo sustituido o abonado no cuenta dos veces.
      const netWithheld = netWithholding(inv).amount;
      let first = true;
      for (const v of [...byRate.values()].sort(
        (a, b) => b.rate - a.rate || a.taxCategory.localeCompare(b.taxCategory),
      )) {
        const rate = v.rate;
        const withholding = first ? netWithheld : 0;
        first = false;
        out.push({
          source: 'own_business',
          withholding,
          invoiceNumber: inv.invoiceNumber,
          issueDate: ddmmyyyy(inv.issueDate ?? fromD),
          invoiceType: inv.invoiceType,
          rectifies: inv.rectifiesInvoice?.invoiceNumber ?? null,
          customerNif: nif,
          customerName: name,
          customerAddress: address,
          taxRate: rate,
          taxCategory: v.taxCategory,
          base: round2(v.base),
          vat: round2(v.vat),
          lineTotal: round2(v.base + v.vat),
          invoiceTotal: round2(Number(inv.total) - (replaced ? Number(replaced.total) : 0)),
          status:
            inv.status === 'rectified'
              ? rectifiedStatusLabel(inv.rectifiedBy)
              : (STATUS_LABELS[inv.status] ?? inv.status),
        });
      }
      // Una factura completa (no simplificada) necesita NIF y domicilio del cliente.
      if (inv.invoiceType !== 'F2') {
        const missing = [...(nif ? [] : ['NIF']), ...(address ? [] : ['Domicilio'])];
        if (missing.length > 0) {
          warnings.push({ invoiceNumber: inv.invoiceNumber, source: 'own_business', missing });
        }
      }
    }
  }

  private async addOwnPayments(
    tenantId: string,
    fromD: Date,
    toD: Date,
    out: AccountantPaymentRow[],
    ownerId: string | null = null,
  ): Promise<void> {
    const rows = await this.admin.payment.findMany({
      where: {
        tenantId,
        // Del emisor pedido (un cobro sin factura es del propio negocio).
        AND: [
          ownerId
            ? { invoice: { ownerId } }
            : { OR: [{ invoiceId: null }, { invoice: { ownerId: null } }] },
        ],
        methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] }, // una compensación con abono no es dinero cobrado
        // Las fianzas no son ingresos: van en su propia hoja.
        NOT: { invoice: { kind: 'deposit_receipt' } },
        OR: [
          {
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            paidAt: { gte: fromD, lte: toD },
          },
          { refundedAt: { gte: fromD, lte: toD }, refundedAmount: { gt: 0 } },
          // Devuelto por el banco: el cobro entró (en su fecha) y salió (en la suya).
          { returnedAt: { not: null }, paidAt: { gte: fromD, lte: toD } },
          { returnedAt: { gte: fromD, lte: toD } },
        ],
      },
      include: {
        invoice: { select: { invoiceNumber: true, kind: true, legacyNumber: true } },
        customer: {
          select: {
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
            documentNumber: true,
          },
        },
      },
    });
    for (const p of rows) {
      const c = p.customer;
      const name = !c
        ? 'Cliente sin identificar (factura simplificada)'
        : c.customerType === 'business'
          ? (c.companyName ?? 'Empresa')
          : [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Cliente';
      const base = {
        source: 'own_business' as const,
        // Un saldo del sistema anterior se cobra contra su factura original.
        invoiceNumber:
          p.invoice?.kind === 'legacy_balance'
            ? `${p.invoice.legacyNumber ?? p.invoice.invoiceNumber} (sistema anterior)`
            : (p.invoice?.invoiceNumber ?? null),
        customerNif: c?.documentNumber ?? null,
        customerName: name,
        method: METHOD_LABELS[p.methodType] ?? p.methodType,
        reference: p.gatewayPaymentId,
      };
      if (p.paidAt && p.paidAt >= fromD && p.paidAt <= toD) {
        out.push({ ...base, date: ddmmyyyyAt(p.paidAt), amount: round2(Number(p.amount)) });
      }
      // La devolución va como una fila aparte, en negativo y en su fecha.
      if (
        p.refundedAt &&
        p.refundedAt >= fromD &&
        p.refundedAt <= toD &&
        Number(p.refundedAmount) > 0
      ) {
        out.push({
          ...base,
          date: ddmmyyyyAt(p.refundedAt),
          amount: -round2(Number(p.refundedAmount)),
          method: `Devolución (${base.method})`,
        });
      }
      // Recibo devuelto por el banco (antes desaparecía de la exportación).
      if (p.returnedAt && p.returnedAt >= fromD && p.returnedAt <= toD) {
        out.push({
          ...base,
          date: ddmmyyyyAt(p.returnedAt),
          amount: -round2(Number(p.amount) - Number(p.refundedAmount)),
          method: `Devuelto por el banco (${base.method})`,
        });
      }
    }
  }

  /**
   * Saldos del sistema anterior que estaban pendientes en algún momento del
   * periodo: importados antes de su fin y no saldados (cobrados o anulados)
   * antes de su inicio. Lo cobrado de ellos ya va en «Cobros» con el número
   * original; aquí, el resumen por saldo.
   */
  private async addLegacyBalances(
    tenantId: string,
    fromT: Date,
    toT: Date,
    out: AccountantLegacyBalanceRow[],
    ownerId: string | null = null,
  ): Promise<void> {
    const rows = await this.admin.invoice.findMany({
      where: {
        tenantId,
        kind: 'legacy_balance',
        deletedAt: null,
        ownerId,
        createdAt: { lte: toT },
        NOT: {
          OR: [
            { status: 'paid', paidAt: { lt: fromT } },
            { status: 'cancelled', cancelledAt: { lt: fromT } },
          ],
        },
      },
      orderBy: [{ legacyIssueDate: 'asc' }, { createdAt: 'asc' }],
      select: {
        legacyNumber: true,
        legacyIssueDate: true,
        legacySource: true,
        invoiceNumber: true,
        status: true,
        total: true,
        amountPaid: true,
        createdAt: true,
        voidedAt: true,
        contract: { select: { contractNumber: true } },
        customer: {
          select: {
            customerType: true,
            firstName: true,
            lastName: true,
            companyName: true,
            documentNumber: true,
          },
        },
        payments: {
          where: {
            methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            paidAt: { gte: fromT, lte: toT },
          },
          select: { amount: true, refundedAmount: true, returnedAt: true },
        },
      },
    });
    for (const r of rows) {
      const c = r.customer;
      const collected = r.payments.reduce(
        (sum, p) => (p.returnedAt ? sum : sum + Number(p.amount) - Number(p.refundedAmount)),
        0,
      );
      const pending =
        r.status === 'issued' || r.status === 'overdue'
          ? Math.max(0, Number(r.total) - Number(r.amountPaid))
          : 0;
      out.push({
        source: 'own_business',
        legacyNumber: r.legacyNumber,
        legacyDate: r.legacyIssueDate ? ddmmyyyy(r.legacyIssueDate) : null,
        origin: r.legacySource,
        customerNif: c?.documentNumber ?? null,
        customerName: !c
          ? 'Cliente'
          : c.customerType === 'business'
            ? (c.companyName ?? 'Empresa')
            : [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Cliente',
        contractNumber: r.contract?.contractNumber ?? null,
        importedAt: ddmmyyyyAt(r.createdAt),
        imported: round2(Number(r.total)),
        collected: round2(collected),
        pending: round2(pending),
        status:
          r.status === 'cancelled'
            ? 'Anulado'
            : r.status === 'paid'
              ? r.voidedAt
                ? 'Saldado (resto anulado)'
                : 'Cobrado'
              : 'Pendiente',
      });
    }
  }

  /** Facturas recibidas (gastos) del periodo, con su desglose si lo tienen. */
  private async addExpenses(
    tenantId: string,
    fromD: Date,
    toD: Date,
    out: AccountantExpenseRow[],
    ownerId: string | null = null,
  ): Promise<void> {
    const [rows, custom] = await Promise.all([
      this.admin.expense.findMany({
        where: { tenantId, ...ownerExpenseWhere(ownerId), expenseDate: { gte: fromD, lte: toD } },
        select: {
          expenseDate: true,
          description: true,
          category: true,
          amount: true,
          baseAmount: true,
          vatRate: true,
          vatAmount: true,
          vatDeductible: true,
          withholdingAmount: true,
          withholdingModel: true,
          totalAmount: true,
          vendor: true,
          vendorTaxId: true,
          invoiceNumber: true,
          paidAt: true,
          paymentMethod: true,
          facility: { select: { name: true } },
          supplier: { select: { name: true } },
        },
        orderBy: { expenseDate: 'asc' },
      }),
      this.admin.expenseCategory.findMany({
        where: { tenantId },
        select: { id: true, name: true },
      }),
    ]);
    for (const e of rows) {
      const broken = e.baseAmount !== null;
      const method = e.paymentMethod
        ? (EXPENSE_PAYMENT_METHOD_LABELS[e.paymentMethod as ExpensePaymentMethod] ??
          e.paymentMethod)
        : null;
      out.push({
        date: ddmmyyyy(e.expenseDate),
        vendorNif: e.vendorTaxId,
        vendorName: e.supplier?.name ?? e.vendor,
        invoiceNumber: e.invoiceNumber,
        description: e.description,
        category: expenseCategoryLabel(e.category, custom),
        facility: e.facility?.name ?? null,
        base: broken ? round2(Number(e.baseAmount)) : null,
        taxRate: broken ? Number(e.vatRate ?? 0) : null,
        vat: broken ? round2(Number(e.vatAmount ?? 0)) : null,
        deductible: !broken ? 'Sin desglosar' : e.vatDeductible ? 'Sí' : 'No',
        withholding: e.withholdingAmount !== null ? round2(Number(e.withholdingAmount)) : null,
        withholdingModel: e.withholdingModel,
        total: round2(Number(e.totalAmount ?? e.amount)),
        payment: e.paidAt
          ? `Pagado el ${ddmmyyyy(e.paidAt)}${method ? ` (${method})` : ''}`
          : 'Pendiente',
      });
    }
  }

  /** Fianzas: recibidas (cobro del justificante), devueltas y retenidas (al liquidar). */
  private async addDeposits(
    tenantId: string,
    fromD: Date,
    toD: Date,
    out: AccountantDepositRow[],
    ownerId: string | null = null,
  ): Promise<void> {
    const name = (
      c: {
        customerType: string;
        firstName: string | null;
        lastName: string | null;
        companyName: string | null;
      } | null,
    ) =>
      !c
        ? 'Cliente'
        : c.customerType === 'business'
          ? (c.companyName ?? 'Empresa')
          : [c.firstName, c.lastName].filter(Boolean).join(' ') || 'Cliente';
    const customerSelect = {
      customerType: true,
      firstName: true,
      lastName: true,
      companyName: true,
      documentNumber: true,
    } as const;

    const received = await this.admin.payment.findMany({
      where: {
        tenantId,
        invoice: { kind: 'deposit_receipt', ownerId },
        OR: [
          {
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            paidAt: { gte: fromD, lte: toD },
          },
          { refundedAt: { gte: fromD, lte: toD }, refundedAmount: { gt: 0 } },
          { returnedAt: { not: null }, paidAt: { gte: fromD, lte: toD } },
          { returnedAt: { gte: fromD, lte: toD } },
        ],
      },
      include: {
        invoice: {
          select: { invoiceNumber: true, contract: { select: { contractNumber: true } } },
        },
        customer: { select: customerSelect },
      },
    });
    for (const p of received) {
      const base = {
        source: 'own_business' as const,
        document: p.invoice?.invoiceNumber ?? '',
        contractNumber: p.invoice?.contract?.contractNumber ?? null,
        customerNif: p.customer?.documentNumber ?? null,
        customerName: name(p.customer),
      };
      if (p.paidAt && p.paidAt >= fromD && p.paidAt <= toD) {
        out.push({
          ...base,
          date: ddmmyyyyAt(p.paidAt),
          movement: 'received',
          amount: round2(Number(p.amount)),
          detail: METHOD_LABELS[p.methodType] ?? p.methodType,
        });
      }
      if (p.refundedAt && p.refundedAt >= fromD && p.refundedAt <= toD) {
        out.push({
          ...base,
          date: ddmmyyyyAt(p.refundedAt),
          movement: 'returned',
          amount: -round2(Number(p.refundedAmount)),
          detail: 'Reembolso del cobro',
        });
      }
      if (p.returnedAt && p.returnedAt >= fromD && p.returnedAt <= toD) {
        out.push({
          ...base,
          date: ddmmyyyyAt(p.returnedAt),
          movement: 'returned',
          amount: -round2(Number(p.amount) - Number(p.refundedAmount)),
          detail: 'Devuelto por el banco',
        });
      }
    }

    // Liquidación al terminar el contrato: lo devuelto y lo que se queda el negocio.
    const settled = await this.admin.contract.findMany({
      where: {
        tenantId,
        ownerId,
        depositSettledAt: { gte: fromD, lte: toD },
        depositAmount: { gt: 0 },
      },
      select: {
        id: true,
        contractNumber: true,
        depositAmount: true,
        depositReturnedAmount: true,
        depositSettledAt: true,
        depositRetentionReason: true,
        customer: { select: customerSelect },
      },
    });
    // Lo que de verdad entró y salió por los justificantes de fianza de cada
    // contrato: la liquidación no repite una devolución ya hecha por el cobro
    // (cancelar una reserva anticipada, desistir) ni devuelve lo que no se cobró.
    const ids = settled.map((c) => c.id);
    const [receiptCounts, receiptPayments] = ids.length
      ? await Promise.all([
          this.admin.invoice.groupBy({
            by: ['contractId'],
            where: { tenantId, kind: 'deposit_receipt', contractId: { in: ids }, deletedAt: null },
            _count: { _all: true },
          }),
          this.admin.payment.findMany({
            where: {
              tenantId,
              status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
              invoice: { kind: 'deposit_receipt', contractId: { in: ids } },
            },
            select: {
              amount: true,
              refundedAmount: true,
              invoice: { select: { contractId: true } },
            },
          }),
        ])
      : [[], []];
    const withReceipts = new Set(receiptCounts.map((r) => r.contractId));
    const moved = new Map<string, { collected: number; refunded: number }>();
    for (const p of receiptPayments) {
      const id = p.invoice?.contractId;
      if (!id) continue;
      const m = moved.get(id) ?? { collected: 0, refunded: 0 };
      m.collected += Number(p.amount);
      m.refunded += Number(p.refundedAmount);
      moved.set(id, m);
    }
    for (const c of settled) {
      let returned = round2(Number(c.depositReturnedAmount ?? 0));
      let retained = round2(Number(c.depositAmount) - returned);
      if (withReceipts.has(c.id)) {
        const m = moved.get(c.id) ?? { collected: 0, refunded: 0 };
        const available = Math.max(0, m.collected - m.refunded);
        returned = round2(Math.min(Math.max(0, returned - m.refunded), available));
        retained = round2(Math.max(0, Math.min(retained, available - returned)));
      }
      const base = {
        source: 'own_business' as const,
        date: ddmmyyyyAt(c.depositSettledAt!),
        document: c.contractNumber,
        contractNumber: c.contractNumber,
        customerNif: c.customer?.documentNumber ?? null,
        customerName: name(c.customer),
      };
      if (returned > 0) {
        out.push({ ...base, movement: 'returned', amount: -returned, detail: null });
      }
      if (retained > 0) {
        out.push({
          ...base,
          movement: 'retained',
          amount: retained,
          detail: c.depositRetentionReason,
        });
      }
    }
  }
}
