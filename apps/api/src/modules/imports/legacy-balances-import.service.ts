import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  type ImportDuplicatePolicy,
  type ImportPreviewDto,
  LEGACY_DEFAULT_CONCEPT,
  LEGACY_DEFAULT_SOURCE,
  type LegacyBalanceImportCommitDto,
  type LegacyBalanceImportDto,
  type LegacyBalanceUndoResultDto,
  parseLegacyAmount,
} from '@storageos/shared';
import Papa from 'papaparse';

import { todayInTimezone } from '../../common/format';
import { toCents } from '../../common/money';
import { AuditService } from '../auth/audit.service';
import { InvoicesService } from '../billing/invoices.service';
import { PrismaService } from '../database/prisma.service';

import {
  buildPreview,
  normalizeDate,
  parseRaw,
  resolveColumns,
  runCommit,
  type RowEval,
  type RowEvaluator,
} from './import-engine';

import type { RequestMeta } from '../auth/auth.service';

type LegacyBalanceField =
  | 'customerEmail'
  | 'customerDocument'
  | 'contractNumber'
  | 'unitCode'
  | 'legacyNumber'
  | 'legacyIssueDate'
  | 'dueDate'
  | 'concept'
  | 'amount'
  | 'balanceType';

/**
 * Catálogo de campos del importador «Saldos pendientes» (contrato común de los
 * importadores: el asistente lo usa para relacionar columnas).
 */
export const LEGACY_BALANCES_IMPORT_FIELDS: {
  key: LegacyBalanceField;
  label: string;
  required: boolean;
  example?: string;
}[] = [
  {
    key: 'customerEmail',
    label: 'Email del inquilino',
    required: false,
    example: 'ana.garcia@example.com',
  },
  {
    key: 'customerDocument',
    label: 'DNI, NIE o CIF del inquilino',
    required: false,
    example: '12345678Z',
  },
  { key: 'contractNumber', label: 'Número de contrato', required: false, example: 'C-2024-0012' },
  { key: 'unitCode', label: 'Código del trastero', required: false, example: 'A-12' },
  {
    key: 'legacyNumber',
    label: 'Número de la factura original',
    required: false,
    example: 'F-2024-0153',
  },
  {
    key: 'legacyIssueDate',
    label: 'Fecha de la factura original',
    required: false,
    example: '01/11/2024',
  },
  { key: 'dueDate', label: 'Vencimiento', required: false, example: '15/11/2024' },
  { key: 'concept', label: 'Concepto', required: false, example: 'Alquiler noviembre 2024' },
  {
    key: 'amount',
    label: 'Importe pendiente con IVA (negativo = a favor del inquilino)',
    required: true,
    example: '60,50',
  },
  {
    key: 'balanceType',
    label: 'Tipo (deuda o a favor)',
    required: false,
    example: 'deuda',
  },
];

/** Alias de cabecera (normalizados: sin acentos, espacios ni mayúsculas). */
export const LEGACY_BALANCES_ALIASES: Record<string, LegacyBalanceField> = {
  customeremail: 'customerEmail',
  email: 'customerEmail',
  correo: 'customerEmail',
  emailcliente: 'customerEmail',
  customerdocument: 'customerDocument',
  documento: 'customerDocument',
  dni: 'customerDocument',
  nif: 'customerDocument',
  cif: 'customerDocument',
  nifcliente: 'customerDocument',
  contractnumber: 'contractNumber',
  contrato: 'contractNumber',
  numerocontrato: 'contractNumber',
  ncontrato: 'contractNumber',
  'n.ºcontrato': 'contractNumber',
  nºcontrato: 'contractNumber',
  numcontrato: 'contractNumber',
  unitcode: 'unitCode',
  trastero: 'unitCode',
  unidad: 'unitCode',
  codigo: 'unitCode',
  codigotrastero: 'unitCode',
  legacynumber: 'legacyNumber',
  factura: 'legacyNumber',
  numerofactura: 'legacyNumber',
  nfactura: 'legacyNumber',
  'n.ºfactura': 'legacyNumber',
  nºfactura: 'legacyNumber',
  numfactura: 'legacyNumber',
  nºrecibo: 'legacyNumber',
  'n.ºrecibo': 'legacyNumber',
  numero: 'legacyNumber',
  recibo: 'legacyNumber',
  numerorecibo: 'legacyNumber',
  documentonumero: 'legacyNumber',
  legacyissuedate: 'legacyIssueDate',
  fecha: 'legacyIssueDate',
  fechafactura: 'legacyIssueDate',
  fechaemision: 'legacyIssueDate',
  fechaexpedicion: 'legacyIssueDate',
  duedate: 'dueDate',
  vencimiento: 'dueDate',
  fechavencimiento: 'dueDate',
  concept: 'concept',
  concepto: 'concept',
  descripcion: 'concept',
  amount: 'amount',
  importe: 'amount',
  pendiente: 'amount',
  importependiente: 'amount',
  saldo: 'amount',
  saldopendiente: 'amount',
  deuda: 'amount',
  total: 'amount',
  balancetype: 'balanceType',
  tipo: 'balanceType',
  tiposaldo: 'balanceType',
  signo: 'balanceType',
};

const TEMPLATE_HEADERS = [
  'customerEmail',
  'customerDocument',
  'contractNumber',
  'unitCode',
  'legacyNumber',
  'legacyIssueDate',
  'dueDate',
  'concept',
  'amount',
] as const;

/** «a favor», «abono», «credito»… → saldo a favor del inquilino. */
const CREDIT_WORDS = new Set([
  'afavor',
  'favor',
  'credito',
  'abono',
  'credit',
  'haber',
  'positivo',
]);
const DEBT_WORDS = new Set(['deuda', 'debe', 'cargo', 'debit', 'pendiente', 'negativo']);

const YMD = /^\d{4}-\d{2}-\d{2}$/;

interface CustomerRef {
  id: string;
}

interface ContractRef {
  id: string;
  customerId: string;
  number: string;
  unitCode: string;
  facilityId: string | null;
  live: boolean;
}

interface LegacyCtx {
  tenantId: string;
  userId: string | null;
  source: string;
  today: string;
  yesterday: string;
  customerByEmail: Map<string, CustomerRef>;
  customerByDoc: Map<string, CustomerRef>;
  contractByNumber: Map<string, ContractRef>;
  contractsByCustomer: Map<string, ContractRef[]>;
  /** Números originales ya importados (no anulados). */
  existingNumbers: Set<string>;
  /** Saldos sin número ya importados: `customerId|céntimos`. */
  existingUnnumbered: Set<string>;
  /** Se rellena al confirmar. */
  importId: string | null;
  credits: { contractId: string; amount: number }[];
  debtsCents: number;
  debtsCount: number;
}

/** Texto plano sin acentos, espacios ni signos. */
function word(v: string): string {
  return v
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[\s_\-.]+/g, '');
}

function validDay(v: string): boolean {
  if (!YMD.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Importación de los saldos pendientes del sistema anterior (SpaceManager u
 * otro). Cada fila es una deuda de una factura de allí (`legacy_balance`: se
 * cobra aquí, pero no es una factura nuestra) o, con importe negativo o tipo
 * «a favor», un saldo a favor del contrato (`contracts.credit_balance`). Sirve
 * también un total único por inquilino (sin número de factura). Los saldos
 * nacen sin recordatorios ni cobros automáticos. Todo va en un lote que se
 * puede deshacer mientras no tenga cobros.
 */
@Injectable()
export class LegacyBalancesImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
    private readonly audit: AuditService,
  ) {}

  template(): string {
    const example: Record<string, string> = {
      customerEmail: 'ana.garcia@example.com',
      customerDocument: '12345678Z',
      contractNumber: '',
      unitCode: 'A-12',
      legacyNumber: 'F-2024-0153',
      legacyIssueDate: '01/11/2024',
      dueDate: '15/11/2024',
      concept: 'Alquiler noviembre 2024',
      amount: '60,50',
    };
    return Papa.unparse({
      fields: [...TEMPLATE_HEADERS],
      data: [TEMPLATE_HEADERS.map((h) => example[h] ?? '')],
    });
  }

  async preview(tenantId: string, csv: string, source?: string): Promise<ImportPreviewDto> {
    const { columns, records } = parseRaw(csv);
    const ctx = await this.prepare(tenantId, null, source);
    return buildPreview(columns, records, this.makeEvaluator(columns, ctx));
  }

  async commit(args: {
    tenantId: string;
    userId: string;
    csv: string;
    onDuplicate: ImportDuplicatePolicy;
    source?: string;
    meta: RequestMeta;
  }): Promise<LegacyBalanceImportCommitDto> {
    const { columns, records } = parseRaw(args.csv);
    const ctx = await this.prepare(args.tenantId, args.userId, args.source);
    const batch = await this.prisma.withTenant(
      (tx) =>
        tx.legacyBalanceImport.create({
          data: { tenantId: args.tenantId, createdByUserId: args.userId, source: ctx.source },
          select: { id: true },
        }),
      args.tenantId,
    );
    ctx.importId = batch.id;
    const result = await runCommit(records, this.makeEvaluator(columns, ctx), args.onDuplicate);
    const creditsCents = ctx.credits.reduce((s, c) => s + toCents(c.amount), 0);
    if (result.summary.created === 0) {
      await this.prisma.withTenant(
        (tx) => tx.legacyBalanceImport.delete({ where: { id: batch.id } }),
        args.tenantId,
      );
      return { ...result, importId: null };
    }
    await this.prisma.withTenant(
      (tx) =>
        tx.legacyBalanceImport.update({
          where: { id: batch.id },
          data: {
            debtsCount: ctx.debtsCount,
            debtsTotal: ctx.debtsCents / 100,
            creditsCount: ctx.credits.length,
            creditsTotal: creditsCents / 100,
            credits: ctx.credits as unknown as Prisma.InputJsonValue,
          },
        }),
      args.tenantId,
    );
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'import.legacy_balances',
      entityType: 'LegacyBalanceImport',
      entityId: batch.id,
      changes: {
        debts: ctx.debtsCount,
        debtsTotal: ctx.debtsCents / 100,
        credits: ctx.credits.length,
        creditsTotal: creditsCents / 100,
        source: ctx.source,
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return { ...result, importId: batch.id };
  }

  /** Lotes importados (los más recientes primero). */
  async listImports(tenantId: string): Promise<LegacyBalanceImportDto[]> {
    return this.prisma.withTenant(async (tx) => {
      const rows = await tx.legacyBalanceImport.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: { createdBy: { select: { fullName: true } } },
      });
      if (rows.length === 0) return [];
      const invoices = await tx.invoice.findMany({
        where: {
          legacyImportId: { in: rows.map((r) => r.id) },
          kind: 'legacy_balance',
          deletedAt: null,
        },
        select: {
          legacyImportId: true,
          status: true,
          total: true,
          amountPaid: true,
          dunningPaused: true,
        },
      });
      return rows.map((r) => {
        const mine = invoices.filter((i) => i.legacyImportId === r.id);
        const open = mine.filter((i) => i.status === 'issued' || i.status === 'overdue');
        const pendingCents = open.reduce(
          (s, i) => s + Math.max(0, toCents(i.total) - toCents(i.amountPaid)),
          0,
        );
        return {
          id: r.id,
          source: r.source,
          createdAt: r.createdAt.toISOString(),
          createdByName: r.createdBy?.fullName ?? null,
          debtsCount: r.debtsCount,
          debtsTotal: Number(r.debtsTotal),
          creditsCount: r.creditsCount,
          creditsTotal: Number(r.creditsTotal),
          pendingTotal: pendingCents / 100,
          withPayments: mine.filter((i) => Number(i.amountPaid) > 0).length,
          remindersPaused: open.filter((i) => i.dunningPaused).length,
          undoneAt: r.undoneAt ? r.undoneAt.toISOString() : null,
        };
      });
    }, tenantId);
  }

  /**
   * Deshace un lote: borra sus saldos sin cobros (ni cobro en curso, remesa,
   * plan de pagos o paso del escalado ya hecho) y resta del contrato los saldos
   * a favor que aún no se han gastado. Lo que no se puede tocar se queda y se
   * cuenta en la respuesta.
   */
  async undo(args: {
    tenantId: string;
    userId: string;
    importId: string;
    meta: RequestMeta;
  }): Promise<LegacyBalanceUndoResultDto> {
    const result = await this.prisma.withTenant(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text), hashtext(${args.importId}::text))`;
      const batch = await tx.legacyBalanceImport.findFirst({ where: { id: args.importId } });
      if (!batch) {
        throw new NotFoundException({
          code: 'import_not_found',
          message: 'Importación no encontrada',
        });
      }
      if (batch.undoneAt) {
        throw new BadRequestException({
          code: 'import_already_undone',
          message: 'Esta importación ya se deshizo',
        });
      }
      const rows = await tx.invoice.findMany({
        where: { legacyImportId: batch.id, kind: 'legacy_balance', deletedAt: null },
        select: {
          id: true,
          total: true,
          amountPaid: true,
          _count: {
            select: {
              payments: true,
              sepaRemittanceItems: true,
              redsysOrders: true,
              bankStatementTxs: true,
            },
          },
          dunningActions: { where: { status: 'executed' }, select: { id: true } },
        },
      });
      const plans = await tx.paymentPlan.findMany({
        where: { status: 'active' },
        select: { invoiceIds: true },
      });
      const inPlan = new Set(plans.flatMap((p) => p.invoiceIds));
      const removable = rows.filter(
        (r) =>
          Number(r.amountPaid) === 0 &&
          r._count.payments === 0 &&
          r._count.sepaRemittanceItems === 0 &&
          r._count.redsysOrders === 0 &&
          r._count.bankStatementTxs === 0 &&
          r.dunningActions.length === 0 &&
          !inPlan.has(r.id),
      );
      const ids = removable.map((r) => r.id);
      if (ids.length > 0) {
        await tx.dunningAction.deleteMany({ where: { invoiceId: { in: ids } } });
        await tx.invoice.deleteMany({ where: { id: { in: ids } } });
      }
      // Saldos a favor: se restan si el contrato aún los tiene sin gastar.
      const credits = Array.isArray(batch.credits)
        ? (batch.credits as unknown as { contractId: string; amount: number }[])
        : [];
      let creditsReverted = 0;
      const keptCredits: typeof credits = [];
      for (const c of credits) {
        const moved = await tx.contract.updateMany({
          where: { id: c.contractId, creditBalance: { gte: c.amount } },
          data: { creditBalance: { decrement: c.amount } },
        });
        if (moved.count === 1) creditsReverted++;
        else keptCredits.push(c);
      }
      const creditsKept = keptCredits.length;
      const kept = rows.length - ids.length;
      await tx.legacyBalanceImport.update({
        where: { id: batch.id },
        data: {
          // Del todo deshecho solo si no queda nada suyo.
          ...(kept === 0 && creditsKept === 0
            ? { undoneAt: new Date(), undoneByUserId: args.userId }
            : {}),
          debtsCount: kept,
          debtsTotal:
            rows.filter((r) => !ids.includes(r.id)).reduce((sum, r) => sum + toCents(r.total), 0) /
            100,
          // Los saldos a favor que se restaron ya no son del lote.
          creditsCount: creditsKept,
          creditsTotal: keptCredits.reduce((sum, c) => sum + toCents(c.amount), 0) / 100,
          credits: keptCredits as unknown as Prisma.InputJsonValue,
        },
      });
      return { removed: ids.length, kept, creditsReverted, creditsKept };
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'import.legacy_balances_undone',
      entityType: 'LegacyBalanceImport',
      entityId: args.importId,
      changes: { ...result },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return result;
  }

  // -------------------------------------------------------------------------

  private async prepare(
    tenantId: string,
    userId: string | null,
    source?: string,
  ): Promise<LegacyCtx> {
    const [tenant, customers, contracts, existing] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.tenant.findFirst({ select: { timezone: true } }),
          tx.customer.findMany({
            where: { deletedAt: null },
            select: { id: true, email: true, documentNumber: true },
          }),
          tx.contract.findMany({
            where: { deletedAt: null, status: { notIn: ['cancelled'] } },
            select: {
              id: true,
              customerId: true,
              contractNumber: true,
              status: true,
              unit: { select: { code: true, facilityId: true } },
            },
          }),
          tx.invoice.findMany({
            where: {
              kind: 'legacy_balance',
              deletedAt: null,
              status: { not: 'cancelled' },
            },
            select: { legacyNumber: true, customerId: true, total: true },
          }),
        ]),
      tenantId,
    );
    const today = todayInTimezone(tenant?.timezone ?? 'Europe/Madrid');
    const customerByEmail = new Map<string, CustomerRef>();
    const customerByDoc = new Map<string, CustomerRef>();
    for (const c of customers) {
      if (c.email) customerByEmail.set(c.email.trim().toLowerCase(), { id: c.id });
      if (c.documentNumber) {
        customerByDoc.set(c.documentNumber.replace(/[\s-]/g, '').toUpperCase(), { id: c.id });
      }
    }
    const contractByNumber = new Map<string, ContractRef>();
    const contractsByCustomer = new Map<string, ContractRef[]>();
    for (const c of contracts) {
      const ref: ContractRef = {
        id: c.id,
        customerId: c.customerId,
        number: c.contractNumber,
        unitCode: c.unit?.code ?? '',
        facilityId: c.unit?.facilityId ?? null,
        live: c.status === 'active' || c.status === 'ending',
      };
      contractByNumber.set(c.contractNumber.trim().toUpperCase(), ref);
      const list = contractsByCustomer.get(c.customerId) ?? [];
      list.push(ref);
      contractsByCustomer.set(c.customerId, list);
    }
    return {
      tenantId,
      userId,
      source: source?.trim() || LEGACY_DEFAULT_SOURCE,
      today: today.toISOString().slice(0, 10),
      yesterday: new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10),
      customerByEmail,
      customerByDoc,
      contractByNumber,
      contractsByCustomer,
      existingNumbers: new Set(
        existing
          .filter((e) => e.legacyNumber)
          .map((e) => (e.legacyNumber as string).trim().toUpperCase()),
      ),
      existingUnnumbered: new Set(
        existing
          .filter((e) => !e.legacyNumber && e.customerId)
          .map((e) => `${e.customerId}|${toCents(e.total)}`),
      ),
      importId: null,
      credits: [],
      debtsCents: 0,
      debtsCount: 0,
    };
  }

  private makeEvaluator(columns: string[], ctx: LegacyCtx): RowEvaluator {
    const fieldByColumn = resolveColumns(columns, LEGACY_BALANCES_ALIASES);
    const seenNumbers = new Set<string>();

    return (raw): RowEval => {
      const get = (field: LegacyBalanceField): string => {
        for (const [col, f] of fieldByColumn) if (f === field) return (raw[col] ?? '').trim();
        return '';
      };
      const errors: string[] = [];

      // Inquilino.
      const email = get('customerEmail').toLowerCase();
      const doc = get('customerDocument').replace(/[\s-]/g, '').toUpperCase();
      let customer: CustomerRef | undefined;
      if (email) customer = ctx.customerByEmail.get(email);
      if (!customer && doc) customer = ctx.customerByDoc.get(doc);
      if (!email && !doc) errors.push('Inquilino: indica su email o su documento');
      else if (!customer) {
        errors.push(
          'Inquilino: no encontrado (importa antes los clientes, o revisa el email o el documento)',
        );
      }

      // Importe y tipo.
      const amount = parseLegacyAmount(get('amount'));
      const typeWord = word(get('balanceType'));
      if (amount === null) errors.push('Importe: indica el importe pendiente (p. ej. 60,50)');
      else if (amount === 0) errors.push('Importe: es 0, no hay nada que importar');
      if (typeWord && !CREDIT_WORDS.has(typeWord) && !DEBT_WORDS.has(typeWord)) {
        errors.push('Tipo: escribe «deuda» o «a favor»');
      }
      const isCredit = CREDIT_WORDS.has(typeWord) || (amount !== null && amount < 0);
      const value = amount === null ? 0 : Math.abs(amount);

      // Contrato: por número, por trastero o el único vivo del inquilino.
      const contractNumber = get('contractNumber').toUpperCase();
      const unitCode = get('unitCode').toUpperCase();
      let contract: ContractRef | undefined;
      if (customer) {
        const own = ctx.contractsByCustomer.get(customer.id) ?? [];
        if (contractNumber) {
          contract = ctx.contractByNumber.get(contractNumber);
          if (!contract) errors.push(`Contrato: no existe el contrato ${get('contractNumber')}`);
          else if (contract.customerId !== customer.id) {
            errors.push(`Contrato: el ${get('contractNumber')} es de otro inquilino`);
            contract = undefined;
          }
        } else if (unitCode) {
          const byUnit = own.filter((c) => c.unitCode.toUpperCase() === unitCode);
          contract = byUnit.find((c) => c.live) ?? byUnit[0];
          if (!contract) {
            errors.push(`Trastero: el inquilino no tiene contrato en el ${get('unitCode')}`);
          }
        } else {
          const live = own.filter((c) => c.live);
          if (live.length === 1) contract = live[0];
          else if (isCredit) {
            errors.push(
              live.length === 0
                ? 'Saldo a favor: el inquilino no tiene ningún contrato vivo donde descontarlo'
                : 'Saldo a favor: el inquilino tiene varios contratos, indica cuál (número o trastero)',
            );
          }
        }
        if (isCredit && contract && !contract.live) {
          errors.push(
            'Saldo a favor: el contrato ya no está vivo, no se podría descontar de ninguna factura',
          );
        }
      }

      // Factura original.
      const legacyNumber = get('legacyNumber') || null;
      const issueRaw = get('legacyIssueDate');
      const issue = issueRaw ? normalizeDate(issueRaw) : '';
      if (issue && !validDay(issue)) errors.push('Fecha: escribe la fecha como 15/11/2024');
      else if (issue && issue > ctx.today) errors.push('Fecha: no puede ser posterior a hoy');
      const dueRaw = get('dueDate');
      const due = dueRaw ? normalizeDate(dueRaw) : '';
      if (due && !validDay(due)) errors.push('Vencimiento: escribe la fecha como 15/11/2024');
      const concept = (get('concept') || LEGACY_DEFAULT_CONCEPT).slice(0, 300);

      if (!isCredit && legacyNumber) {
        const key = legacyNumber.toUpperCase();
        if (seenNumbers.has(key)) errors.push(`Factura: el número ${legacyNumber} está repetido`);
        seenNumbers.add(key);
      }

      if (errors.length > 0 || !customer || amount === null) {
        return { status: 'error', errors };
      }
      const customerId = customer.id;

      if (isCredit) {
        const contractId = contract!.id;
        return {
          status: 'valid',
          errors: [],
          create: async () => {
            await this.prisma.withTenant(
              (tx) =>
                tx.contract.update({
                  where: { id: contractId },
                  data: { creditBalance: { increment: value } },
                }),
              ctx.tenantId,
            );
            ctx.credits.push({ contractId, amount: value });
            return contractId;
          },
        };
      }

      const duplicate = legacyNumber
        ? ctx.existingNumbers.has(legacyNumber.toUpperCase())
        : ctx.existingUnnumbered.has(`${customerId}|${toCents(value)}`);
      // Sin fechas (un total por inquilino): ya se debía, vence ayer.
      const dueDay = due || issue || ctx.yesterday;
      return {
        status: duplicate ? 'duplicate' : 'valid',
        errors: duplicate
          ? [
              legacyNumber
                ? `Ya importado: la factura ${legacyNumber} ya tiene su saldo`
                : 'Ya hay un saldo sin número de este inquilino por el mismo importe',
            ]
          : [],
        create: async () => {
          if (duplicate && legacyNumber) {
            throw new Error(
              `La factura ${legacyNumber} ya tiene su saldo: no se importa dos veces`,
            );
          }
          const created = await this.invoices.createLegacyBalance({
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            customerId,
            contractId: contract?.id ?? null,
            facilityId: contract?.facilityId ?? null,
            legacyNumber,
            legacyIssueDate: issue ? new Date(`${issue}T00:00:00Z`) : null,
            dueDate: new Date(`${dueDay}T00:00:00Z`),
            concept,
            amount: value,
            source: ctx.source,
            importId: ctx.importId,
          });
          ctx.debtsCount++;
          ctx.debtsCents += toCents(value);
          return created.id;
        },
      };
    };
  }
}
