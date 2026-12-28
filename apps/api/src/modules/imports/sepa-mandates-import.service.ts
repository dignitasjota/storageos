import { Injectable } from '@nestjs/common';
import {
  CreateSepaMandateSchema,
  type ImportCommitDto,
  type ImportDuplicatePolicy,
  type ImportPreviewDto,
  type ImportFieldKey,
  SEPA_MANDATE_IMPORT_FIELDS,
  isSepaMandateExpired,
} from '@storageos/shared';

import { todayInTimezone } from '../../common/format';
import { PrismaService } from '../database/prisma.service';
import { SepaService } from '../sepa/sepa.service';

import { ImportColumnMappingsService } from './import-column-mappings.service';
import {
  buildPreview,
  flattenZodErrors,
  normalizeDate,
  parseRaw,
  buildTemplateCsv,
  buildTemplateXlsx,
  runCommit,
  type RowEval,
  type RowEvaluator,
} from './import-engine';

/** Importador (para la relación de columnas guardada). */
const IMPORTER = 'sepa-mandates';

type MandateField = ImportFieldKey<typeof SEPA_MANDATE_IMPORT_FIELDS>;

const MANDATE_ALIASES: Record<string, MandateField> = {
  customeremail: 'customerEmail',
  email: 'customerEmail',
  correo: 'customerEmail',
  customerdocument: 'customerDocument',
  documento: 'customerDocument',
  dni: 'customerDocument',
  nif: 'customerDocument',
  cif: 'customerDocument',
  iban: 'iban',
  cuenta: 'iban',
  bic: 'bic',
  swift: 'bic',
  signedat: 'signedAt',
  fechafirma: 'signedAt',
  firma: 'signedAt',
  fecha: 'signedAt',
  reference: 'reference',
  referencia: 'reference',
  referenciamandato: 'reference',
  mandato: 'reference',
  umr: 'reference',
  alreadycollected: 'alreadyCollected',
  yacobrado: 'alreadyCollected',
  cobrado: 'alreadyCollected',
  recurrente: 'alreadyCollected',
  // Nombres habituales de otros programas (SpaceManager y similares).
  emailcliente: 'customerEmail',
  emailinquilino: 'customerEmail',
  mail: 'customerEmail',
  dnicliente: 'customerDocument',
  nifcliente: 'customerDocument',
  nifcif: 'customerDocument',
  nie: 'customerDocument',
  cuentabancaria: 'iban',
  numerodecuenta: 'iban',
  bankaccount: 'iban',
  fechamandato: 'signedAt',
  fechadefirma: 'signedAt',
  fechafirmamandato: 'signedAt',
  mandatedate: 'signedAt',
  datesigned: 'signedAt',
  refmandato: 'reference',
  idmandato: 'reference',
  mandatereference: 'reference',
  mandateref: 'reference',
  mandateid: 'reference',
  primeradeudo: 'alreadyCollected',
};

/** Caracteres que admite una referencia de mandato SEPA (máx. 35). */
const REFERENCE_RE = /^[A-Za-z0-9+?/:().,' -]{1,35}$/;
const YES = new Set(['si', 'sí', 's', 'yes', 'y', 'true', '1', 'x', 'rcur']);

interface MandatesCtx {
  tenantId: string;
  customerByEmail: Map<string, string>;
  customerByDoc: Map<string, string>;
  /** Clientes con un mandato activo (importar otro lo sustituye). */
  withActiveMandate: Set<string>;
  existingReferences: Set<string>;
  /** Hoy en hora de España (YYYY-MM-DD). */
  today: string;
}

/**
 * Importación de mandatos SEPA de otro sistema. Conserva la referencia de cada
 * mandato (cambiarla equivale a un mandato nuevo) y, si ya hubo cobros, lo deja
 * como recurrente (RCUR) para que la primera remesa no vaya como primer adeudo.
 * Un cliente con mandato activo cuenta como duplicado: por defecto se omite; con
 * «crear igualmente», el importado sustituye al actual.
 */
@Injectable()
export class SepaMandatesImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sepa: SepaService,
    private readonly mappings: ImportColumnMappingsService,
  ) {}

  template(): string {
    return buildTemplateCsv(SEPA_MANDATE_IMPORT_FIELDS);
  }

  templateXlsx(): Promise<string> {
    return buildTemplateXlsx(SEPA_MANDATE_IMPORT_FIELDS, 'Plantilla de importación: Mandatos SEPA');
  }

  async preview(
    tenantId: string,
    csv: string,
    columnMap?: Record<string, string> | null,
  ): Promise<ImportPreviewDto> {
    const { columns, records } = parseRaw(csv);
    const cols = await this.columns(tenantId, columns, records, columnMap);
    const ctx = await this.prepare(tenantId);
    return buildPreview(
      columns,
      records,
      this.makeEvaluator(cols.fieldByColumn, ctx),
      cols.mapping,
    );
  }

  async commit(args: {
    tenantId: string;
    csv: string;
    onDuplicate: ImportDuplicatePolicy;
    columnMap?: Record<string, string> | null;
  }): Promise<ImportCommitDto> {
    const { columns, records } = parseRaw(args.csv);
    const cols = await this.columns(args.tenantId, columns, records, args.columnMap);
    const ctx = await this.prepare(args.tenantId);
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
        userId: null,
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
      fields: SEPA_MANDATE_IMPORT_FIELDS,
      aliases: MANDATE_ALIASES,
      columnMap: columnMap ?? null,
    });
  }

  private async prepare(tenantId: string): Promise<MandatesCtx> {
    const [customers, mandates] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.customer.findMany({
            where: { deletedAt: null },
            select: { id: true, email: true, documentNumber: true },
          }),
          tx.sepaMandate.findMany({ select: { customerId: true, reference: true, status: true } }),
        ]),
      tenantId,
    );
    const customerByEmail = new Map<string, string>();
    const customerByDoc = new Map<string, string>();
    for (const c of customers) {
      if (c.email) customerByEmail.set(c.email.toLowerCase(), c.id);
      if (c.documentNumber) customerByDoc.set(c.documentNumber.toUpperCase(), c.id);
    }
    return {
      tenantId,
      customerByEmail,
      customerByDoc,
      withActiveMandate: new Set(
        mandates.filter((m) => m.status === 'active').map((m) => m.customerId),
      ),
      existingReferences: new Set(mandates.map((m) => m.reference.toUpperCase())),
      today: todayInTimezone('Europe/Madrid').toISOString().slice(0, 10),
    };
  }

  private makeEvaluator(fieldByColumn: Map<string, MandateField>, ctx: MandatesCtx): RowEvaluator {
    // Referencias ya vistas en el propio fichero (dos filas con la misma).
    const seenReferences = new Set<string>();

    return (raw): RowEval => {
      const get = (field: MandateField): string => {
        for (const [col, f] of fieldByColumn) if (f === field) return (raw[col] ?? '').trim();
        return '';
      };
      const errors: string[] = [];

      const email = get('customerEmail').toLowerCase();
      const doc = get('customerDocument').toUpperCase();
      let customerId: string | undefined;
      if (email) customerId = ctx.customerByEmail.get(email);
      if (!customerId && doc) customerId = ctx.customerByDoc.get(doc);
      if (!email && !doc) errors.push('customer: indica email o documento del inquilino');
      else if (!customerId) errors.push('customer: inquilino no encontrado');

      const reference = get('reference');
      if (reference) {
        if (!REFERENCE_RE.test(reference)) {
          errors.push("reference: hasta 35 caracteres (letras, números y + ? / - : ( ) . , ')");
        } else if (ctx.existingReferences.has(reference.toUpperCase())) {
          errors.push(`reference: ya existe un mandato con la referencia ${reference}`);
        } else if (seenReferences.has(reference.toUpperCase())) {
          errors.push(`reference: repetida en el fichero (${reference})`);
        }
      }

      const parsed = CreateSepaMandateSchema.safeParse({
        signedOutside: true,
        customerId: customerId ?? '00000000-0000-0000-0000-000000000000',
        iban: get('iban'),
        ...(get('bic') ? { bic: get('bic') } : {}),
        signedAt: normalizeDate(get('signedAt')),
      });
      const alreadyCollected = YES.has(get('alreadyCollected').toLowerCase());
      if (!parsed.success) errors.push(...flattenZodErrors(parsed.error));
      else if (parsed.data.signedAt && parsed.data.signedAt > ctx.today) {
        errors.push('signedAt: la fecha de firma no puede ser posterior a hoy');
      } else if (
        parsed.data.signedAt &&
        !alreadyCollected &&
        isSepaMandateExpired(null, parsed.data.signedAt, ctx.today)
      ) {
        // 36 meses sin ningún adeudo: caducaría nada más importarlo.
        errors.push(
          'signedAt: firmado hace más de 36 meses y sin cobros, ya está caducado. Si se ha cobrado con él, marca «ya cobrado»; si no, el inquilino tiene que firmar uno nuevo.',
        );
      }

      if (errors.length || !customerId || !parsed.success) {
        return { status: 'error', errors };
      }
      if (reference) seenReferences.add(reference.toUpperCase());

      const input = { ...parsed.data, customerId };
      const sequenceType = alreadyCollected ? 'RCUR' : 'FRST';
      const duplicate = ctx.withActiveMandate.has(customerId);
      return {
        status: duplicate ? 'duplicate' : 'valid',
        errors: duplicate ? ['El inquilino ya tiene un mandato activo (se sustituiría)'] : [],
        create: () =>
          this.sepa
            .createMandate(ctx.tenantId, input, {
              ...(reference ? { reference } : {}),
              sequenceType,
              // El fichero ya se revisó: no se para por un adeudo en una remesa
              // viva del mandato que sustituye, se avisa al equipo.
              notifyLiveDebits: true,
            })
            .then((m) => m.id),
      };
    };
  }
}
