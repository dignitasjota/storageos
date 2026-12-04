import { Injectable } from '@nestjs/common';
import {
  type ImportDuplicatePolicy,
  type ImportFieldKey,
  type ImportPreviewDto,
  LEGACY_DEFAULT_SOURCE_SYSTEM,
  LEGACY_INVOICE_IMPORT_FIELDS,
  type LegacyInvoicesImportCommitDto,
  parseLegacyAmount,
  parseLegacyDate,
  parseLegacyStatus,
  resolveLegacyAmounts,
} from '@storageos/shared';

import { todayInTimezone } from '../../common/format';
import { AuditService } from '../auth/audit.service';
import { PrismaService } from '../database/prisma.service';
import { ImportColumnMappingsService } from '../imports/import-column-mappings.service';
import {
  buildPreview,
  buildTemplateCsv,
  buildTemplateXlsx,
  parseRaw,
  runCommit,
  type RowEval,
  type RowEvaluator,
} from '../imports/import-engine';

import type { RequestMeta } from '../auth/auth.service';

/** Importador (para la relación de columnas guardada). */
const IMPORTER = 'legacy-invoices';

export type LegacyInvoiceField = ImportFieldKey<typeof LEGACY_INVOICE_IMPORT_FIELDS>;

/**
 * Alias de cabecera (normalizados: sin acentos, espacios, guiones bajos ni
 * mayúsculas), con los nombres habituales de los programas de trasteros en
 * español y en inglés (SpaceManager exporta en inglés).
 */
export const LEGACY_INVOICE_ALIASES: Record<string, LegacyInvoiceField> = {
  customeremail: 'customerEmail',
  email: 'customerEmail',
  correo: 'customerEmail',
  mail: 'customerEmail',
  emailcliente: 'customerEmail',
  emailinquilino: 'customerEmail',
  customerdocument: 'customerDocument',
  documento: 'customerDocument',
  dni: 'customerDocument',
  nif: 'customerDocument',
  cif: 'customerDocument',
  nie: 'customerDocument',
  nifcliente: 'customerDocument',
  taxid: 'customerDocument',
  vatnumber: 'customerDocument',
  customername: 'customerName',
  customer: 'customerName',
  cliente: 'customerName',
  inquilino: 'customerName',
  nombre: 'customerName',
  nombrecliente: 'customerName',
  razonsocial: 'customerName',
  name: 'customerName',
  tenant: 'customerName',
  contractnumber: 'contractNumber',
  contrato: 'contractNumber',
  numcontrato: 'contractNumber',
  ncontrato: 'contractNumber',
  numerocontrato: 'contractNumber',
  unitcode: 'unitCode',
  unidad: 'unitCode',
  trastero: 'unitCode',
  unit: 'unitCode',
  unitno: 'unitCode',
  codigotrastero: 'unitCode',
  box: 'unitCode',
  number: 'number',
  numero: 'number',
  factura: 'number',
  numfactura: 'number',
  nfactura: 'number',
  nºfactura: 'number',
  'n.ºfactura': 'number',
  numerofactura: 'number',
  invoice: 'number',
  invoiceno: 'number',
  invoicenumber: 'number',
  invoiceid: 'number',
  issuedate: 'issueDate',
  fecha: 'issueDate',
  fechafactura: 'issueDate',
  fechaemision: 'issueDate',
  date: 'issueDate',
  invoicedate: 'issueDate',
  duedate: 'dueDate',
  vencimiento: 'dueDate',
  fechavencimiento: 'dueDate',
  concept: 'concept',
  concepto: 'concept',
  descripcion: 'concept',
  description: 'concept',
  detalle: 'concept',
  base: 'base',
  baseimponible: 'base',
  net: 'base',
  netamount: 'base',
  subtotal: 'base',
  taxamount: 'taxAmount',
  iva: 'taxAmount',
  cuotaiva: 'taxAmount',
  impuestos: 'taxAmount',
  vat: 'taxAmount',
  vatamount: 'taxAmount',
  tax: 'taxAmount',
  total: 'total',
  importe: 'total',
  importetotal: 'total',
  totalfactura: 'total',
  gross: 'total',
  grossamount: 'total',
  amount: 'total',
  amountpaid: 'amountPaid',
  cobrado: 'amountPaid',
  pagado: 'amountPaid',
  importecobrado: 'amountPaid',
  importepagado: 'amountPaid',
  paid: 'amountPaid',
  outstanding: 'outstanding',
  balance: 'outstanding',
  balancedue: 'outstanding',
  pendiente: 'outstanding',
  importependiente: 'outstanding',
  saldopendiente: 'outstanding',
  status: 'status',
  estado: 'status',
  situacion: 'status',
  paidat: 'paidAt',
  fechapago: 'paidAt',
  fechacobro: 'paidAt',
  paiddate: 'paidAt',
  paymentdate: 'paidAt',
  datepaid: 'paidAt',
  sourcesystem: 'sourceSystem',
  sistema: 'sourceSystem',
  sistemaorigen: 'sourceSystem',
  origen: 'sourceSystem',
  programa: 'sourceSystem',
  source: 'sourceSystem',
};

/** Texto para comparar nombres: sin acentos, mayúsculas ni espacios de más. */
const nameKey = (v: string) =>
  v
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const YES_NO: Record<string, boolean> = {
  si: true,
  sí: true,
  s: true,
  yes: true,
  y: true,
  true: true,
  no: false,
  n: false,
  false: false,
};

const docKey = (v: string) => v.replace(/[\s.-]/g, '').toUpperCase();

interface ContractRef {
  id: string;
  contractNumber: string;
  unitCode: string;
  startDate: string;
  endDate: string | null;
}

interface ExistingInvoice {
  id: string;
  hasBalance: boolean;
}

interface LegacyCtx {
  tenantId: string;
  defaultSource: string;
  customerByEmail: Map<string, string>;
  customerByDoc: Map<string, string>;
  customerByName: Map<string, string>;
  ambiguousNames: Set<string>;
  contractsByCustomer: Map<string, ContractRef[]>;
  /** Facturas ya importadas: `sistema\u0000número` → id. */
  existing: Map<string, ExistingInvoice>;
  today: string;
}

export interface LegacyRowValue {
  customerId: string;
  contractId: string | null;
  unitLabel: string | null;
  sourceSystem: string;
  number: string;
  issueDate: string;
  dueDate: string | null;
  concept: string | null;
  base: number;
  taxAmount: number;
  total: number;
  amountPaid: number;
  status: 'paid' | 'pending' | 'cancelled';
  paidAt: string | null;
}

const invoiceKey = (source: string, number: string) =>
  `${source.trim().toLowerCase()}\u0000${number.trim()}`;

/**
 * Importación del histórico de facturación de otro programa (solo consulta).
 * Cada importación es un lote que se puede deshacer. Una factura ya importada
 * (mismo programa y número) cuenta como duplicada: por defecto se omite; con
 * «crear igualmente» la importada sustituye a la que había (salvo que esa ya
 * tenga su saldo pendiente creado).
 */
@Injectable()
export class LegacyInvoicesImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mappings: ImportColumnMappingsService,
  ) {}

  template(): string {
    return buildTemplateCsv(LEGACY_INVOICE_IMPORT_FIELDS);
  }

  templateXlsx(): Promise<string> {
    return buildTemplateXlsx(
      LEGACY_INVOICE_IMPORT_FIELDS,
      'Plantilla de importación: Histórico de facturación',
    );
  }

  private columns(
    tenantId: string,
    columns: string[],
    records: Record<string, string>[],
    columnMap?: Record<string, string> | null,
  ) {
    return this.mappings.resolve({
      tenantId,
      importer: IMPORTER,
      columns,
      records,
      fields: LEGACY_INVOICE_IMPORT_FIELDS,
      aliases: LEGACY_INVOICE_ALIASES,
      columnMap: columnMap ?? null,
    });
  }

  async preview(
    tenantId: string,
    csv: string,
    opts: {
      sourceSystem?: string | undefined;
      columnMap?: Record<string, string> | null;
    } = {},
  ): Promise<ImportPreviewDto> {
    const { columns, records } = parseRaw(csv);
    const cols = await this.columns(tenantId, columns, records, opts.columnMap);
    const ctx = await this.prepare(tenantId, opts.sourceSystem);
    return buildPreview(
      columns,
      records,
      this.makeEvaluator(cols.fieldByColumn, ctx, async () => ''),
      cols.mapping,
    );
  }

  async commit(args: {
    tenantId: string;
    userId: string;
    csv: string;
    onDuplicate: ImportDuplicatePolicy;
    sourceSystem?: string | undefined;
    fileName?: string | undefined;
    columnMap?: Record<string, string> | null;
    meta?: RequestMeta;
  }): Promise<LegacyInvoicesImportCommitDto> {
    const { columns, records } = parseRaw(args.csv);
    const cols = await this.columns(args.tenantId, columns, records, args.columnMap);
    const ctx = await this.prepare(args.tenantId, args.sourceSystem);
    // El lote se crea con la primera factura que entra.
    let batchId: string | null = null;
    const ensureBatch = async (): Promise<string> => {
      if (batchId) return batchId;
      const batch = await this.prisma.withTenant(
        (tx) =>
          tx.legacyInvoiceBatch.create({
            data: {
              tenantId: args.tenantId,
              sourceSystem: ctx.defaultSource,
              fileName: args.fileName ?? null,
              createdByUserId: args.userId,
            },
            select: { id: true },
          }),
        args.tenantId,
      );
      batchId = batch.id;
      return batchId;
    };
    const result = await runCommit(
      records,
      this.makeEvaluator(cols.fieldByColumn, ctx, ensureBatch),
      args.onDuplicate,
    );
    await this.mappings
      .remember({
        tenantId: args.tenantId,
        importer: IMPORTER,
        columns,
        mapping: cols.mapping,
        userId: args.userId,
      })
      .catch(() => undefined);

    // Lotes que se han quedado sin facturas (todas sustituidas por esta importación).
    await this.prisma.withTenant(
      (tx) =>
        tx.legacyInvoiceBatch.deleteMany({
          where: { invoices: { none: {} }, ...(batchId ? { id: { not: batchId } } : {}) },
        }),
      args.tenantId,
    );
    if (batchId) {
      const id: string = batchId;
      const stats = await this.prisma.withTenant(async (tx) => {
        const agg = await tx.legacyInvoice.aggregate({
          where: { batchId: id },
          _count: { _all: true },
          _sum: { total: true },
        });
        if (agg._count._all === 0) {
          // Todas fallaron al guardarse: el lote vacío no se queda.
          await tx.legacyInvoiceBatch.delete({ where: { id } });
          return null;
        }
        await tx.legacyInvoiceBatch.update({
          where: { id },
          data: { rowCount: agg._count._all, total: agg._sum.total ?? 0 },
        });
        return { count: agg._count._all, total: Number(agg._sum.total ?? 0) };
      }, args.tenantId);
      if (!stats) batchId = null;
      else {
        await this.audit.write({
          tenantId: args.tenantId,
          userId: args.userId,
          action: 'legacy_invoices.imported',
          entityType: 'LegacyInvoiceBatch',
          entityId: id,
          changes: {
            invoices: stats.count,
            total: stats.total,
            sourceSystem: ctx.defaultSource,
            ...(args.fileName ? { fileName: args.fileName } : {}),
          },
          ipAddress: args.meta?.ipAddress ?? null,
          userAgent: args.meta?.userAgent ?? null,
        });
      }
    }
    return { ...result, batchId };
  }

  private async prepare(tenantId: string, sourceSystem: string | undefined): Promise<LegacyCtx> {
    const [customers, contracts, existing] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.customer.findMany({
            where: { deletedAt: null, mergedIntoCustomerId: null },
            select: {
              id: true,
              email: true,
              documentNumber: true,
              customerType: true,
              firstName: true,
              lastName: true,
              companyName: true,
            },
          }),
          tx.contract.findMany({
            where: { deletedAt: null },
            select: {
              id: true,
              customerId: true,
              contractNumber: true,
              startDate: true,
              endDate: true,
              unit: { select: { code: true } },
            },
          }),
          tx.legacyInvoice.findMany({
            select: { id: true, sourceSystem: true, number: true, balanceInvoiceId: true },
          }),
        ]),
      tenantId,
    );
    const customerByEmail = new Map<string, string>();
    const customerByDoc = new Map<string, string>();
    const customerByName = new Map<string, string>();
    const ambiguousNames = new Set<string>();
    const addName = (name: string | null | undefined, id: string) => {
      if (!name) return;
      const key = nameKey(name);
      if (!key) return;
      const prev = customerByName.get(key);
      if (prev && prev !== id) ambiguousNames.add(key);
      else customerByName.set(key, id);
    };
    for (const c of customers) {
      if (c.email) customerByEmail.set(c.email.trim().toLowerCase(), c.id);
      if (c.documentNumber) customerByDoc.set(docKey(c.documentNumber), c.id);
      if (c.customerType === 'business') addName(c.companyName, c.id);
      else {
        addName([c.firstName, c.lastName].filter(Boolean).join(' '), c.id);
        // «Apellidos, Nombre», como suelen listar los programas de gestión.
        if (c.firstName && c.lastName) addName(`${c.lastName} ${c.firstName}`, c.id);
      }
    }
    for (const key of ambiguousNames) customerByName.delete(key);

    const contractsByCustomer = new Map<string, ContractRef[]>();
    for (const k of contracts) {
      const list = contractsByCustomer.get(k.customerId) ?? [];
      list.push({
        id: k.id,
        contractNumber: k.contractNumber,
        unitCode: k.unit.code.trim().toLowerCase(),
        startDate: k.startDate.toISOString().slice(0, 10),
        endDate: k.endDate ? k.endDate.toISOString().slice(0, 10) : null,
      });
      contractsByCustomer.set(k.customerId, list);
    }

    return {
      tenantId,
      defaultSource: sourceSystem?.trim() || LEGACY_DEFAULT_SOURCE_SYSTEM,
      customerByEmail,
      customerByDoc,
      customerByName,
      ambiguousNames,
      contractsByCustomer,
      existing: new Map(
        existing.map((e) => [
          invoiceKey(e.sourceSystem, e.number),
          { id: e.id, hasBalance: e.balanceInvoiceId !== null },
        ]),
      ),
      today: todayInTimezone('Europe/Madrid').toISOString().slice(0, 10),
    };
  }

  private makeEvaluator(
    fieldByColumn: Map<string, LegacyInvoiceField>,
    ctx: LegacyCtx,
    ensureBatch: () => Promise<string>,
  ): RowEvaluator {
    // Facturas ya vistas en el propio fichero (dos filas con el mismo número).
    const seen = new Set<string>();

    return (raw): RowEval => {
      const get = (field: LegacyInvoiceField): string => {
        for (const [col, f] of fieldByColumn) if (f === field) return (raw[col] ?? '').trim();
        return '';
      };
      const errors: string[] = [];
      const notes: string[] = [];

      // Inquilino: email, documento o, si no, nombre (solo si no se repite).
      const email = get('customerEmail').toLowerCase();
      const doc = get('customerDocument');
      const name = get('customerName');
      let customerId: string | undefined;
      if (email) customerId = ctx.customerByEmail.get(email);
      if (!customerId && doc) customerId = ctx.customerByDoc.get(docKey(doc));
      if (!customerId && name) {
        const key = nameKey(name);
        if (ctx.ambiguousNames.has(key)) {
          errors.push(
            `cliente: hay varios inquilinos llamados «${name}»; indica su email o documento`,
          );
        } else {
          customerId = ctx.customerByName.get(key);
        }
      }
      if (!email && !doc && !name) {
        errors.push('cliente: indica el email, el documento o el nombre del inquilino');
      } else if (!customerId && !errors.length) {
        errors.push('cliente: inquilino no encontrado (impórtalo antes)');
      }

      const number = get('number');
      if (!number) errors.push('número: falta el número de la factura');
      else if (number.length > 60) errors.push('número: como mucho 60 caracteres');

      const issueRaw = get('issueDate');
      const issueDate = parseLegacyDate(issueRaw);
      if (!issueRaw) errors.push('fecha: falta la fecha de la factura');
      else if (!issueDate) errors.push(`fecha: «${issueRaw}» no es una fecha válida`);
      else if (issueDate > ctx.today)
        errors.push('fecha: la factura no puede ser de una fecha futura');

      const optionalDate = (field: LegacyInvoiceField, label: string): string | null => {
        const v = get(field);
        if (!v) return null;
        const d = parseLegacyDate(v);
        if (!d) errors.push(`${label}: «${v}» no es una fecha válida`);
        return d;
      };
      const dueDate = optionalDate('dueDate', 'vencimiento');
      const paidAt = optionalDate('paidAt', 'fecha de pago');

      const amount = (field: LegacyInvoiceField, label: string): number | null => {
        const v = get(field);
        if (!v) return null;
        const n = parseLegacyAmount(v);
        if (n === null) errors.push(`${label}: «${v}» no es un importe válido`);
        else if (Math.abs(n) >= 10_000_000) errors.push(`${label}: importe demasiado grande`);
        return n;
      };
      const base = amount('base', 'base');
      const taxAmount = amount('taxAmount', 'IVA');
      const total = amount('total', 'total');
      // «Cobrado» a veces es un sí/no (p. ej. la columna «Paid»): vale como estado.
      const paidFlag = YES_NO[get('amountPaid').toLowerCase()];
      let amountPaid = paidFlag === undefined ? amount('amountPaid', 'cobrado') : null;
      const outstanding = amount('outstanding', 'pendiente');

      const statusRaw = get('status');
      let status = parseLegacyStatus(statusRaw);
      if (statusRaw && !status) {
        errors.push(`estado: «${statusRaw}» no se reconoce (usa pagada, pendiente o anulada)`);
      }
      if (!status && paidFlag !== undefined) status = paidFlag ? 'paid' : 'pending';

      const rawSource = get('sourceSystem');
      const sourceSystem = (rawSource || ctx.defaultSource).slice(0, 60);
      const concept = get('concept').slice(0, 500) || null;
      const unitCode = get('unitCode');

      if (errors.length || !customerId || !number || !issueDate) {
        return { status: 'error', errors };
      }

      // Con el total y lo pendiente se sabe lo cobrado.
      const knownTotal =
        total ?? (base !== null ? Math.round((base + (taxAmount ?? 0)) * 100) / 100 : null);
      if (amountPaid === null && outstanding !== null && knownTotal !== null) {
        amountPaid = Math.round((knownTotal - outstanding) * 100) / 100;
        if (!status) status = outstanding <= 0.005 ? 'paid' : 'pending';
      }
      const amounts = resolveLegacyAmounts({ base, taxAmount, total, amountPaid, status });
      if (!amounts.ok) return { status: 'error', errors: amounts.errors };
      const value = amounts.value;
      if (value.status === 'paid' && !paidAt) {
        notes.push('Aviso: sin fecha de pago');
      }

      // Contrato: por su número o por el trastero en la fecha de la factura.
      let contractId: string | null = null;
      const contractNumber = get('contractNumber');
      const contracts = ctx.contractsByCustomer.get(customerId) ?? [];
      if (contractNumber) {
        const found = contracts.find(
          (k) => k.contractNumber.toLowerCase() === contractNumber.toLowerCase(),
        );
        if (!found) {
          return {
            status: 'error',
            errors: [`contrato: ${contractNumber} no es un contrato de este inquilino`],
          };
        }
        contractId = found.id;
      } else if (unitCode) {
        const onUnit = contracts.filter((k) => k.unitCode === unitCode.toLowerCase());
        const covering = onUnit.find(
          (k) => k.startDate <= issueDate && (!k.endDate || k.endDate >= issueDate),
        );
        const chosen =
          covering ?? [...onUnit].sort((a, b) => b.startDate.localeCompare(a.startDate))[0];
        if (chosen) contractId = chosen.id;
        else
          notes.push(`Aviso: no tiene contrato en el trastero ${unitCode}; se guarda sin enlazar`);
      }

      const key = invoiceKey(sourceSystem, number);
      if (seen.has(key)) {
        return { status: 'error', errors: [`número: ${number} repetido en el fichero`] };
      }
      seen.add(key);
      const existing = ctx.existing.get(key);
      if (existing?.hasBalance) {
        return {
          status: 'error',
          errors: [
            `número: la factura ${number} ya está importada y tiene su saldo pendiente creado; no se puede sustituir`,
          ],
        };
      }

      const row: LegacyRowValue = {
        customerId,
        contractId,
        unitLabel: unitCode ? unitCode.slice(0, 60) : null,
        sourceSystem,
        number,
        issueDate,
        dueDate,
        concept,
        ...value,
        paidAt,
      };
      return {
        status: existing ? 'duplicate' : 'valid',
        errors: existing ? ['Ya importada (se sustituiría)', ...notes] : notes,
        create: async () => {
          const batchId = await ensureBatch();
          return this.prisma.withTenant(async (tx) => {
            if (existing) {
              // Solo se sustituye si sigue sin saldo enlazado.
              const gone = await tx.legacyInvoice.deleteMany({
                where: { id: existing.id, balanceInvoiceId: null },
              });
              if (gone.count === 0) {
                throw new Error(
                  `La factura ${number} ya tiene su saldo pendiente creado; no se puede sustituir`,
                );
              }
            }
            const created = await tx.legacyInvoice.create({
              data: {
                tenantId: ctx.tenantId,
                batchId,
                customerId: row.customerId,
                contractId: row.contractId,
                sourceSystem: row.sourceSystem,
                number: row.number,
                issueDate: new Date(`${row.issueDate}T00:00:00Z`),
                dueDate: row.dueDate ? new Date(`${row.dueDate}T00:00:00Z`) : null,
                concept: row.concept,
                unitLabel: row.unitLabel,
                base: row.base,
                taxAmount: row.taxAmount,
                total: row.total,
                amountPaid: row.amountPaid,
                status: row.status,
                paidAt: row.paidAt ? new Date(`${row.paidAt}T00:00:00Z`) : null,
              },
              select: { id: true },
            });
            return created.id;
          }, ctx.tenantId);
        },
      };
    };
  }
}
