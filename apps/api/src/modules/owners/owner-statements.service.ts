import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  NON_CASH_PAYMENT_METHODS,
  OWNER_FEE_VAT_PCT,
  type OwnerStatementDto,
  type OwnerStatementExpenseLine,
  type OwnerStatementPaymentLine,
} from '@storageos/shared';

import { linkSecrets } from '../../common/crypto/link-keys';
import { formatEur, zonedDayStart, zonedNextDayStart } from '../../common/format';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { addAmounts, subtractAmounts, toCents } from '../../common/money';
import { ownerStatementKey, ownerStatementPdfUrl } from '../../common/owner-statement-token';
import { escapeHtml, tenantEmailShell } from '../../common/tenant-email-layout';
import { AuditService } from '../auth/audit.service';
import { CommunicationsService } from '../communications/communications.service';
import { PrismaService } from '../database/prisma.service';

import { OwnersService } from './owners.service';

import type { Env } from '../../config/env.schema';
import type { OwnerStatement, Prisma } from '@storageos/database';

/** La liquidación guardada con su factura de honorarios (si la hay). */
type StatementRow = OwnerStatement & {
  feeInvoice: { id: string; invoiceNumber: string; total: Prisma.Decimal; status: string } | null;
};

/** Una factura de honorarios en estos estados ya no cuenta (se puede emitir otra). */
export const VOID_INVOICE_STATUSES = new Set(['cancelled', 'rectified']);

const FEE_INVOICE_SELECT = {
  feeInvoice: { select: { id: true, invoiceNumber: true, total: true, status: true } },
} as const;

const round2 = (n: number) => Math.round(n * 100) / 100;
const day = (d: Date) => d.toISOString().slice(0, 10);
/** Día de un instante (cobro) en hora de España. */
const dayAt = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(d);
const sum = (xs: number[]) => xs.reduce((acc, x) => addAmounts(acc, x), 0);

/** Meses naturales que toca el periodo (para la cuota fija mensual). */
export function monthsInPeriod(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return Math.max(1, ty * 12 + tm - (fy * 12 + fm) + 1);
}

/** Honorarios del administrador: % de lo cobrado (neto) o cuota fija al mes. */
export function ownerFee(
  feeType: string,
  feeValue: number,
  collectedNet: number,
  months: number,
): { base: number; vat: number } {
  const base =
    feeType === 'fixed'
      ? round2(feeValue * months)
      : round2((Math.max(0, collectedNet) * feeValue) / 100);
  return { base, vat: round2((base * OWNER_FEE_VAT_PCT) / 100) };
}

type Detail = {
  payments: OwnerStatementPaymentLine[];
  expenseLines: OwnerStatementExpenseLine[];
  feeType: 'percentage' | 'fixed';
  feeValue: number;
};

/**
 * Liquidación al propietario (plan Administrador): lo cobrado de los
 * contratos de sus locales en el periodo, menos lo devuelto, los honorarios
 * del administrador (con IVA) y los gastos de sus locales.
 */
@Injectable()
export class OwnerStatementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly owners: OwnersService,
    private readonly communications: CommunicationsService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async compute(
    tenantId: string,
    ownerId: string,
    from: string,
    to: string,
  ): Promise<OwnerStatementDto> {
    const owner = await this.owners.findOrThrow(tenantId, ownerId);
    // Columnas DATE (gastos, fecha de factura): el día tal cual.
    const start = new Date(`${from}T00:00:00.000Z`);
    const endExclusive = new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 86_400_000);
    // Columnas con hora (cobros, devoluciones): días en hora de España.
    const startAt = zonedDayStart(from);
    const endAtExclusive = zonedNextDayStart(to);
    const ownerInvoice = { ownerId, kind: RECEIVABLE_KIND, deletedAt: null };
    const notCash = { notIn: [...NON_CASH_PAYMENT_METHODS] };

    const [paid, refunds, returned, expenses, withheld, pendingRows] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.payment.findMany({
            where: {
              status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
              methodType: notCash,
              paidAt: { gte: startAt, lt: endAtExclusive },
              invoice: ownerInvoice,
            },
            orderBy: { paidAt: 'asc' },
            select: {
              id: true,
              amount: true,
              paidAt: true,
              refundedAmount: true,
              refundedAt: true,
              invoice: {
                select: {
                  invoiceNumber: true,
                  customer: {
                    select: {
                      customerType: true,
                      companyName: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                  contract: { select: { unit: { select: { code: true } } } },
                },
              },
            },
          }),
          tx.payment.findMany({
            where: {
              methodType: notCash,
              refundedAt: { gte: startAt, lt: endAtExclusive },
              refundedAmount: { gt: 0 },
              invoice: ownerInvoice,
            },
            select: { id: true, refundedAmount: true },
          }),
          // Devueltos por el banco (o contracargo) en el periodo de cobros de
          // periodos anteriores: ya se liquidaron y ahora hay que descontarlos.
          // (Los cobrados y devueltos dentro del periodo ya no cuentan como cobro.)
          tx.payment.findMany({
            where: {
              methodType: notCash,
              returnedAt: { gte: startAt, lt: endAtExclusive },
              paidAt: { lt: startAt },
              invoice: ownerInvoice,
            },
            select: { amount: true },
          }),
          tx.expense.findMany({
            where: {
              facility: { ownerId },
              expenseDate: { gte: start, lt: endExclusive },
            },
            orderBy: { expenseDate: 'asc' },
            select: {
              expenseDate: true,
              description: true,
              amount: true,
              facility: { select: { name: true } },
            },
          }),
          tx.invoice.aggregate({
            where: {
              ...ownerInvoice,
              status: { notIn: ['draft', 'cancelled'] },
              issueDate: { gte: start, lt: endExclusive },
            },
            _sum: { withholdingAmount: true },
          }),
          tx.invoice.findMany({
            where: { ...ownerInvoice, status: { in: ['issued', 'overdue'] } },
            select: { total: true, amountPaid: true },
          }),
        ]),
      tenantId,
    );

    const refundedById = new Map(refunds.map((r) => [r.id, Number(r.refundedAmount)]));
    const payments: OwnerStatementPaymentLine[] = paid.map((p) => {
      const c = p.invoice?.customer;
      return {
        date: dayAt(p.paidAt ?? startAt),
        invoiceNumber: p.invoice?.invoiceNumber ?? null,
        customerName: c
          ? c.customerType === 'business'
            ? (c.companyName ?? 'Empresa')
            : [c.firstName, c.lastName].filter(Boolean).join(' ')
          : 'Cliente',
        unitCode: p.invoice?.contract?.unit.code ?? null,
        amount: Number(p.amount),
        refunded: refundedById.get(p.id) ?? 0,
      };
    });
    const collected = sum(paid.map((p) => Number(p.amount)));
    const refunded = round2(
      sum(refunds.map((r) => Number(r.refundedAmount))) +
        sum(returned.map((r) => Number(r.amount))),
    );
    const collectedNet = subtractAmounts(collected, refunded);
    const feeType = owner.feeType === 'fixed' ? 'fixed' : 'percentage';
    const fee = ownerFee(feeType, Number(owner.feeValue), collectedNet, monthsInPeriod(from, to));
    const expenseLines: OwnerStatementExpenseLine[] = expenses.map((e) => ({
      date: day(e.expenseDate),
      description: e.description,
      facilityName: e.facility?.name ?? null,
      amount: Number(e.amount),
    }));
    const expensesTotal = sum(expenseLines.map((e) => e.amount));
    const pending = sum(
      pendingRows.map((r) => subtractAmounts(Number(r.total), Number(r.amountPaid))),
    );

    return {
      id: null,
      ownerId,
      ownerName: owner.legalName,
      ownerTaxId: owner.taxId,
      ownerIbanLast4: owner.ibanLast4,
      periodStart: from,
      periodEnd: to,
      collected,
      refunded,
      feeType,
      feeValue: Number(owner.feeValue),
      feeBase: fee.base,
      feeVat: fee.vat,
      expenses: expensesTotal,
      withholding: Number(withheld._sum.withholdingAmount ?? 0),
      net: round2(collectedNet - fee.base - fee.vat - expensesTotal),
      pending,
      payments,
      expenseLines,
      sentAt: null,
      sentTo: null,
      feeInvoice: null,
    };
  }

  /** Guarda la foto de la liquidación (y la envía al propietario por email). */
  async save(args: {
    tenantId: string;
    userId: string;
    ownerId: string;
    from: string;
    to: string;
    send: boolean;
  }): Promise<OwnerStatementDto> {
    const dto = await this.compute(args.tenantId, args.ownerId, args.from, args.to);
    const owner = await this.owners.findOrThrow(args.tenantId, args.ownerId);
    if (args.send && !owner.email) {
      throw new BadRequestException({
        code: 'owner_without_email',
        message: 'Pon el email del propietario para enviarle la liquidación',
      });
    }
    // Con la factura de honorarios ya emitida, recalcular la liquidación con
    // otros honorarios dejaría la factura descuadrada: hay que anularla o
    // rectificarla antes.
    const previous = await this.prisma.withTenant(
      (tx) =>
        tx.ownerStatement.findFirst({
          where: {
            ownerId: args.ownerId,
            periodStart: new Date(`${args.from}T00:00:00.000Z`),
            periodEnd: new Date(`${args.to}T00:00:00.000Z`),
          },
          include: FEE_INVOICE_SELECT,
        }),
      args.tenantId,
    );
    if (
      previous?.feeInvoice &&
      !VOID_INVOICE_STATUSES.has(previous.feeInvoice.status) &&
      (toCents(Number(previous.feeBase)) !== toCents(dto.feeBase) ||
        toCents(Number(previous.feeVat)) !== toCents(dto.feeVat))
    ) {
      throw new ConflictException({
        code: 'statement_fee_invoiced',
        message: `Esta liquidación ya tiene su factura de honorarios (${previous.feeInvoice.invoiceNumber}) y los honorarios han cambiado: anula o rectifica la factura antes de volver a guardarla`,
      });
    }
    const detail: Detail = {
      payments: dto.payments,
      expenseLines: dto.expenseLines,
      feeType: dto.feeType,
      feeValue: dto.feeValue,
    };
    const values = {
      collected: dto.collected,
      refunded: dto.refunded,
      feeBase: dto.feeBase,
      feeVat: dto.feeVat,
      expenses: dto.expenses,
      withholding: dto.withholding,
      net: dto.net,
      pending: dto.pending,
      detail: detail as unknown as Prisma.InputJsonValue,
    };
    let row = await this.prisma.withTenant(
      (tx) =>
        tx.ownerStatement.upsert({
          where: {
            ownerId_periodStart_periodEnd: {
              ownerId: args.ownerId,
              periodStart: new Date(`${args.from}T00:00:00.000Z`),
              periodEnd: new Date(`${args.to}T00:00:00.000Z`),
            },
          },
          create: {
            tenantId: args.tenantId,
            ownerId: args.ownerId,
            periodStart: new Date(`${args.from}T00:00:00.000Z`),
            periodEnd: new Date(`${args.to}T00:00:00.000Z`),
            createdByUserId: args.userId,
            ...values,
          },
          update: values,
          include: FEE_INVOICE_SELECT,
        }),
      args.tenantId,
    );

    if (args.send && owner.email) {
      const tenant = await this.prisma.withTenant(
        (tx) =>
          tx.tenant.findUniqueOrThrow({
            where: { id: args.tenantId },
            select: { name: true, portalLogoUrl: true, portalBrandColor: true },
          }),
        args.tenantId,
      );
      // El correo no admite adjuntos: lleva un enlace firmado al PDF.
      const pdfUrl = ownerStatementPdfUrl(
        this.config.get('API_BASE_URL', { infer: true }),
        ownerStatementKey(linkSecrets(this.config)),
        args.tenantId,
        row.id,
      );
      const { subject, html, text } = renderStatementEmail(
        { ...dto, feeInvoice: this.toDto(row, owner).feeInvoice },
        tenant.name,
        pdfUrl,
      );
      // Por Comunicaciones del tenant: ahí ve si llegó o rebotó (el enlace
      // firmado del PDF se guarda tapado).
      await this.communications.sendImmediate({
        tenantId: args.tenantId,
        channel: 'email',
        recipient: owner.email,
        subject,
        bodyHtml: tenantEmailShell(
          { name: tenant.name, logoUrl: tenant.portalLogoUrl, brandColor: tenant.portalBrandColor },
          html,
        ),
        bodyText: text,
        source: 'owner.statement',
      });
      row = await this.prisma.withTenant(
        (tx) =>
          tx.ownerStatement.update({
            where: { id: row.id },
            data: { sentAt: new Date(), sentTo: owner.email },
            include: FEE_INVOICE_SELECT,
          }),
        args.tenantId,
      );
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: args.send ? 'owner.statement_sent' : 'owner.statement_saved',
      entityType: 'Owner',
      entityId: args.ownerId,
      changes: { from: args.from, to: args.to, net: dto.net },
    });
    return this.toDto(row, owner);
  }

  async list(tenantId: string, ownerId: string): Promise<OwnerStatementDto[]> {
    const owner = await this.owners.findOrThrow(tenantId, ownerId);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.ownerStatement.findMany({
          where: { ownerId },
          orderBy: { periodStart: 'desc' },
          take: 36,
          include: FEE_INVOICE_SELECT,
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r, owner));
  }

  /** Una liquidación guardada del propietario (404 si no es suya). */
  async findSaved(
    tenantId: string,
    ownerId: string,
    statementId: string,
  ): Promise<OwnerStatementDto> {
    const owner = await this.owners.findOrThrow(tenantId, ownerId);
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.ownerStatement.findFirst({
          where: { id: statementId, ownerId },
          include: FEE_INVOICE_SELECT,
        }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'statement_not_found',
        message: 'Liquidación no encontrada',
      });
    }
    return this.toDto(row, owner);
  }

  toDto(
    r: StatementRow,
    owner: { legalName: string; taxId: string; ibanLast4: string | null },
  ): OwnerStatementDto {
    const d = r.detail as unknown as Detail;
    return {
      id: r.id,
      ownerId: r.ownerId,
      ownerName: owner.legalName,
      ownerTaxId: owner.taxId,
      ownerIbanLast4: owner.ibanLast4,
      periodStart: day(r.periodStart),
      periodEnd: day(r.periodEnd),
      collected: Number(r.collected),
      refunded: Number(r.refunded),
      feeType: d.feeType,
      feeValue: d.feeValue,
      feeBase: Number(r.feeBase),
      feeVat: Number(r.feeVat),
      expenses: Number(r.expenses),
      withholding: Number(r.withholding),
      net: Number(r.net),
      pending: Number(r.pending),
      payments: d.payments,
      expenseLines: d.expenseLines,
      sentAt: r.sentAt?.toISOString() ?? null,
      sentTo: r.sentTo,
      feeInvoice: r.feeInvoice
        ? {
            id: r.feeInvoice.id,
            invoiceNumber: r.feeInvoice.invoiceNumber,
            total: Number(r.feeInvoice.total),
            status: r.feeInvoice.status,
          }
        : null,
    };
  }
}

/** Correo de la liquidación (HTML ya escapado + texto plano). */
export function renderStatementEmail(
  s: OwnerStatementDto,
  tenantName: string,
  /** Enlace firmado al PDF (el correo no lleva adjuntos). */
  pdfUrl?: string,
): { subject: string; html: string; text: string } {
  const eur = (n: number) => formatEur(n);
  const period = `${s.periodStart.split('-').reverse().join('/')} – ${s.periodEnd.split('-').reverse().join('/')}`;
  const feeLabel =
    s.feeType === 'fixed'
      ? `Honorarios de administración (cuota fija)`
      : `Honorarios de administración (${s.feeValue} % de lo cobrado)`;
  const rows: Array<[string, number, boolean?]> = [
    ['Cobrado', s.collected],
    ...(s.refunded > 0 ? ([['Devuelto', -s.refunded]] as Array<[string, number]>) : []),
    [feeLabel, -s.feeBase],
    [`IVA de los honorarios (${OWNER_FEE_VAT_PCT} %)`, -s.feeVat],
    ...(s.expenses > 0
      ? ([['Gastos de tus locales', -s.expenses]] as Array<[string, number]>)
      : []),
    ['A transferir', s.net, true],
  ];
  const table = rows
    .map(
      ([label, amount, strong]) =>
        `<tr><td style="padding:4px 12px 4px 0">${strong ? '<strong>' : ''}${escapeHtml(label)}${strong ? '</strong>' : ''}</td><td style="padding:4px 0;text-align:right">${strong ? '<strong>' : ''}${escapeHtml(eur(amount))}${strong ? '</strong>' : ''}</td></tr>`,
    )
    .join('');
  const paymentRows = s.payments
    .map(
      (p) =>
        `<tr><td style="padding:2px 8px 2px 0">${escapeHtml(p.date.split('-').reverse().join('/'))}</td><td style="padding:2px 8px 2px 0">${escapeHtml(p.invoiceNumber ?? '')}</td><td style="padding:2px 8px 2px 0">${escapeHtml(p.customerName)}${p.unitCode ? ` · ${escapeHtml(p.unitCode)}` : ''}</td><td style="padding:2px 0;text-align:right">${escapeHtml(eur(p.amount))}</td></tr>`,
    )
    .join('');
  const expenseRows = s.expenseLines
    .map(
      (e) =>
        `<tr><td style="padding:2px 8px 2px 0">${escapeHtml(e.date.split('-').reverse().join('/'))}</td><td style="padding:2px 8px 2px 0">${escapeHtml(e.description)}</td><td style="padding:2px 8px 2px 0">${escapeHtml(e.facilityName ?? '')}</td><td style="padding:2px 0;text-align:right">${escapeHtml(eur(e.amount))}</td></tr>`,
    )
    .join('');
  const html = [
    `<p>Hola, ${escapeHtml(s.ownerName)}:</p>`,
    `<p>Te enviamos la liquidación de tus inmuebles del periodo ${escapeHtml(period)}.</p>`,
    `<table style="border-collapse:collapse;font-size:14px">${table}</table>`,
    pdfUrl ? `<p><a href="${escapeHtml(pdfUrl)}">Descargar la liquidación en PDF</a></p>` : '',
    s.ownerIbanLast4
      ? `<p>Te lo transferimos a tu cuenta terminada en ${escapeHtml(s.ownerIbanLast4)}.</p>`
      : '',
    s.withholding > 0
      ? `<p>Los inquilinos han retenido ${escapeHtml(eur(s.withholding))} de IRPF en las facturas del periodo; te llegarán sus certificados de retenciones.</p>`
      : '',
    s.pending > 0 ? `<p>Pendiente de cobro a día de hoy: ${escapeHtml(eur(s.pending))}.</p>` : '',
    paymentRows
      ? `<h3 style="font-size:15px">Cobros</h3><table style="border-collapse:collapse;font-size:13px">${paymentRows}</table>`
      : '',
    expenseRows
      ? `<h3 style="font-size:15px">Gastos</h3><table style="border-collapse:collapse;font-size:13px">${expenseRows}</table>`
      : '',
    `<p>${escapeHtml(tenantName)}</p>`,
  ].join('');
  const text = [
    `Hola, ${s.ownerName}:`,
    '',
    `Liquidación del periodo ${period}.`,
    '',
    ...rows.map(([label, amount]) => `${label}: ${eur(amount)}`),
    ...(pdfUrl ? ['', `Descarga la liquidación en PDF: ${pdfUrl}`] : []),
    ...(s.ownerIbanLast4
      ? ['', `Te lo transferimos a tu cuenta terminada en ${s.ownerIbanLast4}.`]
      : []),
    ...(s.withholding > 0 ? [`IRPF retenido por los inquilinos: ${eur(s.withholding)}.`] : []),
    ...(s.pending > 0 ? [`Pendiente de cobro hoy: ${eur(s.pending)}.`] : []),
    '',
    tenantName,
  ].join('\n');
  return { subject: `Liquidación ${period} — ${tenantName}`, html, text };
}
