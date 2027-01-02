import { Injectable } from '@nestjs/common';
import {
  type ContractBillingCycleValue,
  CreateContractSchema,
  type ImportCommitDto,
  type ImportDuplicatePolicy,
  type ImportPreviewDto,
  type ImportFieldKey,
  CONTRACT_IMPORT_FIELDS,
} from '@storageos/shared';

import { ContractsService } from '../contracts/contracts.service';
import { PrismaService } from '../database/prisma.service';

import { ImportColumnMappingsService } from './import-column-mappings.service';
import {
  buildPreview,
  facilitiesByName,
  flattenZodErrors,
  normalizeDate,
  readAmount,
  parseRaw,
  buildTemplateCsv,
  buildTemplateXlsx,
  runCommit,
  type RowEval,
  type RowEvaluator,
} from './import-engine';

import type { RequestMeta } from '../auth/auth.service';

/** Importador (para la relación de columnas guardada). */
const IMPORTER = 'contracts';

type ContractField = ImportFieldKey<typeof CONTRACT_IMPORT_FIELDS>;

const CONTRACT_ALIASES: Record<string, ContractField> = {
  customeremail: 'customerEmail',
  email: 'customerEmail',
  correo: 'customerEmail',
  customerdocument: 'customerDocument',
  documento: 'customerDocument',
  dni: 'customerDocument',
  nif: 'customerDocument',
  cif: 'customerDocument',
  unitcode: 'unitCode',
  code: 'unitCode',
  codigo: 'unitCode',
  trastero: 'unitCode',
  facility: 'facility',
  local: 'facility',
  startdate: 'startDate',
  fechainicio: 'startDate',
  inicio: 'startDate',
  enddate: 'endDate',
  fechafin: 'endDate',
  fin: 'endDate',
  pricemonthly: 'priceMonthly',
  precio: 'priceMonthly',
  preciomensual: 'priceMonthly',
  billingcycle: 'billingCycle',
  ciclo: 'billingCycle',
  depositamount: 'depositAmount',
  fianza: 'depositAmount',
  deposito: 'depositAmount',
  discountamount: 'discountAmount',
  descuento: 'discountAmount',
  notes: 'notes',
  notas: 'notes',
  observaciones: 'notes',
  // Nombres habituales de otros programas (SpaceManager y similares).
  emailcliente: 'customerEmail',
  emailinquilino: 'customerEmail',
  emailaddress: 'customerEmail',
  mail: 'customerEmail',
  dnicliente: 'customerDocument',
  nifcliente: 'customerDocument',
  documentocliente: 'customerDocument',
  documentoinquilino: 'customerDocument',
  nifcif: 'customerDocument',
  nie: 'customerDocument',
  unit: 'unitCode',
  unitno: 'unitCode',
  unitnumber: 'unitCode',
  unidad: 'unitCode',
  nunidad: 'unitCode',
  ntrastero: 'unitCode',
  codigotrastero: 'unitCode',
  codigounidad: 'unitCode',
  centro: 'facility',
  site: 'facility',
  store: 'facility',
  location: 'facility',
  fechaalta: 'startDate',
  fechaentrada: 'startDate',
  fechadeinicio: 'startDate',
  fechadealta: 'startDate',
  movein: 'startDate',
  moveindate: 'startDate',
  alta: 'startDate',
  fechabaja: 'endDate',
  fechasalida: 'endDate',
  fechadefin: 'endDate',
  fechadebaja: 'endDate',
  moveout: 'endDate',
  moveoutdate: 'endDate',
  baja: 'endDate',
  cuota: 'priceMonthly',
  cuotamensual: 'priceMonthly',
  tarifa: 'priceMonthly',
  importemensual: 'priceMonthly',
  alquiler: 'priceMonthly',
  rent: 'priceMonthly',
  rate: 'priceMonthly',
  monthlyrate: 'priceMonthly',
  monthlyrent: 'priceMonthly',
  periodicidad: 'billingCycle',
  frecuencia: 'billingCycle',
  deposit: 'depositAmount',
  importefianza: 'depositAmount',
  discount: 'discountAmount',
  descuentomensual: 'discountAmount',
  comentarios: 'notes',
};

const BILLING_CYCLE_ALIASES: Record<string, ContractBillingCycleValue> = {
  monthly: 'monthly',
  mensual: 'monthly',
  weekly: 'weekly',
  semanal: 'weekly',
  daily: 'daily',
  diario: 'daily',
};

interface ContractsCtx {
  customerByEmail: Map<string, string>;
  customerByDoc: Map<string, string>;
  existingContracts: Set<string>;
  unitsByCode: Map<string, { id: string; facilityId: string }[]>;
  facilityByName: Map<string, string>;
  ambiguousFacilities: Set<string>;
  tenantId: string;
  userId: string;
  meta: RequestMeta;
}

const contractKey = (customerId: string, unitId: string, startDate: string) =>
  `${customerId}:${unitId}:${startDate.slice(0, 10)}`;

@Injectable()
export class ContractsImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly mappings: ImportColumnMappingsService,
  ) {}

  template(): string {
    return buildTemplateCsv(CONTRACT_IMPORT_FIELDS);
  }

  templateXlsx(): Promise<string> {
    return buildTemplateXlsx(CONTRACT_IMPORT_FIELDS, 'Plantilla de importación: Contratos');
  }

  async preview(
    tenantId: string,
    csv: string,
    columnMap?: Record<string, string> | null,
  ): Promise<ImportPreviewDto> {
    const { columns, records } = parseRaw(csv);
    const cols = await this.columns(tenantId, columns, records, columnMap);
    const ctx = await this.prepare(tenantId, '', {});
    return buildPreview(
      columns,
      records,
      this.makeEvaluator(cols.fieldByColumn, ctx),
      cols.mapping,
    );
  }

  async commit(args: {
    tenantId: string;
    userId: string;
    meta: RequestMeta;
    csv: string;
    onDuplicate: ImportDuplicatePolicy;
    columnMap?: Record<string, string> | null;
  }): Promise<ImportCommitDto> {
    const { columns, records } = parseRaw(args.csv);
    const cols = await this.columns(args.tenantId, columns, records, args.columnMap);
    const ctx = await this.prepare(args.tenantId, args.userId, args.meta);
    const result = await runCommit(
      records,
      this.makeEvaluator(cols.fieldByColumn, ctx),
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
    return result;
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
      fields: CONTRACT_IMPORT_FIELDS,
      aliases: CONTRACT_ALIASES,
      columnMap: columnMap ?? null,
    });
  }

  private async prepare(
    tenantId: string,
    userId: string,
    meta: RequestMeta,
  ): Promise<ContractsCtx> {
    const [customers, units, facilities, contracts] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.customer.findMany({
            where: { deletedAt: null },
            select: { id: true, email: true, documentNumber: true },
          }),
          tx.unit.findMany({ select: { id: true, code: true, facilityId: true } }),
          tx.facility.findMany({ where: { deletedAt: null }, select: { id: true, name: true } }),
          tx.contract.findMany({
            where: { deletedAt: null, status: { not: 'cancelled' } },
            select: { customerId: true, unitId: true, startDate: true },
          }),
        ]),
      tenantId,
    );

    const customerByEmail = new Map<string, string>();
    const customerByDoc = new Map<string, string>();
    for (const c of customers) {
      if (c.email) customerByEmail.set(c.email.toLowerCase(), c.id);
      if (c.documentNumber) customerByDoc.set(c.documentNumber.toUpperCase(), c.id);
    }
    const unitsByCode = new Map<string, { id: string; facilityId: string }[]>();
    for (const u of units) {
      const key = u.code.toUpperCase();
      const arr = unitsByCode.get(key) ?? [];
      arr.push({ id: u.id, facilityId: u.facilityId });
      unitsByCode.set(key, arr);
    }
    const { byName: facilityByName, ambiguous: ambiguousFacilities } = facilitiesByName(facilities);

    return {
      customerByEmail,
      customerByDoc,
      existingContracts: new Set(
        contracts.map((c) => contractKey(c.customerId, c.unitId, c.startDate.toISOString())),
      ),
      unitsByCode,
      facilityByName,
      ambiguousFacilities,
      tenantId,
      userId,
      meta,
    };
  }

  private makeEvaluator(
    fieldByColumn: Map<string, ContractField>,
    ctx: ContractsCtx,
  ): RowEvaluator {
    return (raw): RowEval => {
      const get = (field: ContractField): string => {
        for (const [col, f] of fieldByColumn) if (f === field) return (raw[col] ?? '').trim();
        return '';
      };

      const errors: string[] = [];

      // Resolver inquilino por email o documento.
      const email = get('customerEmail').toLowerCase();
      const doc = get('customerDocument').toUpperCase();
      let customerId: string | undefined;
      if (email) customerId = ctx.customerByEmail.get(email);
      if (!customerId && doc) customerId = ctx.customerByDoc.get(doc);
      if (!email && !doc) errors.push('customer: indica email o documento del inquilino');
      else if (!customerId) errors.push('customer: inquilino no encontrado');

      // Resolver trastero por código (+ local opcional para desambiguar).
      const code = get('unitCode').toUpperCase();
      const facilityName = get('facility');
      let unitId: string | undefined;
      if (!code) {
        errors.push('unitCode: falta el código del trastero');
      } else {
        const matches = ctx.unitsByCode.get(code) ?? [];
        if (matches.length === 0) {
          errors.push(`unitCode: trastero no encontrado "${get('unitCode')}"`);
        } else if (matches.length === 1) {
          unitId = matches[0]!.id;
        } else if (ctx.ambiguousFacilities.has(facilityName.toLowerCase())) {
          errors.push(
            `facility: hay varios locales llamados "${facilityName}", cambia uno de nombre`,
          );
        } else if (facilityName) {
          const facilityId = ctx.facilityByName.get(facilityName.toLowerCase());
          unitId = matches.find((m) => m.facilityId === facilityId)?.id;
          if (!unitId)
            errors.push(`unitCode: código ambiguo y local no coincide "${get('unitCode')}"`);
        } else {
          errors.push(
            `unitCode: código en varios locales, especifica "facility": ${get('unitCode')}`,
          );
        }
      }

      const priceMonthly = readAmount(get('priceMonthly'), 'precio', errors);
      const depositAmount = readAmount(get('depositAmount'), 'fianza', errors);
      const discountAmount = readAmount(get('discountAmount'), 'descuento', errors);

      if (errors.length || !customerId || !unitId) {
        return { status: 'error', errors };
      }

      const candidate = {
        customerId,
        unitId,
        startDate: normalizeDate(get('startDate')),
        ...(get('endDate') ? { endDate: normalizeDate(get('endDate')) } : {}),
        priceMonthly,
        ...(get('billingCycle')
          ? {
              billingCycle:
                BILLING_CYCLE_ALIASES[get('billingCycle').toLowerCase()] ?? get('billingCycle'),
            }
          : {}),
        ...(depositAmount !== undefined ? { depositAmount } : {}),
        ...(discountAmount !== undefined ? { discountAmount } : {}),
        ...(get('notes') ? { notes: get('notes') } : {}),
      };
      const parsed = CreateContractSchema.safeParse(candidate);
      if (!parsed.success) {
        return { status: 'error', errors: flattenZodErrors(parsed.error) };
      }

      // Mismo inquilino, trastero y fecha: ya está (o viene dos veces).
      const key = contractKey(customerId, unitId, String(parsed.data.startDate));
      const repeated = ctx.existingContracts.has(key);
      ctx.existingContracts.add(key);
      return {
        status: repeated ? 'duplicate' : 'valid',
        errors: repeated
          ? ['Ya hay un contrato de este inquilino en este trastero con esa fecha']
          : [],
        create: () =>
          this.contracts
            .create({
              tenantId: ctx.tenantId,
              userId: ctx.userId,
              input: parsed.data,
              meta: ctx.meta,
            })
            .then((c) => c.id),
      };
    };
  }
}
