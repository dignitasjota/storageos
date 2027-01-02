import { Injectable } from '@nestjs/common';
import {
  CreateCustomerSchema,
  type CreateCustomerInput,
  type ImportColumnMappingDto,
  type ImportCommitRowResult,
  type ImportCustomersCommitDto,
  type ImportCustomersPreviewDto,
  type ImportDuplicatePolicy,
  type ImportPreviewRowDto,
  type ImportFieldKey,
  CUSTOMER_IMPORT_FIELDS,
} from '@storageos/shared';
import Papa from 'papaparse';

import { AuditService } from '../auth/audit.service';
import { CustomersService } from '../customers/customers.service';
import { PrismaService } from '../database/prisma.service';

import { ImportColumnMappingsService } from './import-column-mappings.service';
import { buildTemplateCsv, buildTemplateXlsx, fieldReader } from './import-engine';

import type { RequestMeta } from '../auth/auth.service';

/** Importador (para la relación de columnas guardada). */
const IMPORTER = 'customers';

type CustomerField = ImportFieldKey<typeof CUSTOMER_IMPORT_FIELDS>;

/**
 * Mapa alias normalizado -> campo. Además valen la clave y la etiqueta de cada
 * campo del catálogo. Incluye los nombres habituales de otros programas de
 * trasteros (SpaceManager y similares) en español e inglés.
 */
const HEADER_ALIASES: Record<string, CustomerField> = {
  customertype: 'customerType',
  tipo: 'customerType',
  tipocliente: 'customerType',
  tipodecliente: 'customerType',
  clienttype: 'customerType',
  firstname: 'firstName',
  nombre: 'firstName',
  forename: 'firstName',
  lastname: 'lastName',
  apellidos: 'lastName',
  apellido: 'lastName',
  surname: 'lastName',
  companyname: 'companyName',
  company: 'companyName',
  empresa: 'companyName',
  razonsocial: 'companyName',
  nombreempresa: 'companyName',
  nombrefiscal: 'companyName',
  documenttype: 'documentType',
  tipodocumento: 'documentType',
  tipodedocumento: 'documentType',
  documentnumber: 'documentNumber',
  documento: 'documentNumber',
  dni: 'documentNumber',
  nie: 'documentNumber',
  nif: 'documentNumber',
  cif: 'documentNumber',
  nifcif: 'documentNumber',
  dninie: 'documentNumber',
  dninif: 'documentNumber',
  cifnif: 'documentNumber',
  idnumber: 'documentNumber',
  email: 'email',
  correo: 'email',
  correoelectronico: 'email',
  mail: 'email',
  emailaddress: 'email',
  phone: 'phone',
  telefono: 'phone',
  telefono1: 'phone',
  telefonomovil: 'phone',
  movil: 'phone',
  tel: 'phone',
  mobile: 'phone',
  mobilephone: 'phone',
  telephone: 'phone',
  address: 'address',
  address1: 'address',
  addressline1: 'address',
  direccion: 'address',
  domicilio: 'address',
  city: 'city',
  town: 'city',
  ciudad: 'city',
  poblacion: 'city',
  localidad: 'city',
  municipio: 'city',
  postalcode: 'postalCode',
  postcode: 'postalCode',
  zip: 'postalCode',
  cp: 'postalCode',
  codigopostal: 'postalCode',
  country: 'country',
  pais: 'country',
  emergencycontact: 'emergencyContactName',
  contactoemergencia: 'emergencyContactName',
  contactoalternativo: 'emergencyContactName',
  emergencyphone: 'emergencyContactPhone',
  telefonoemergencia: 'emergencyContactPhone',
  notes: 'notes',
  notas: 'notes',
  observaciones: 'notes',
  comentarios: 'notes',
  tags: 'tags',
  etiquetas: 'tags',
};

const CUSTOMER_TYPE_ALIASES: Record<string, 'individual' | 'business'> = {
  individual: 'individual',
  particular: 'individual',
  persona: 'individual',
  'persona fisica': 'individual',
  'persona física': 'individual',
  private: 'individual',
  personal: 'individual',
  business: 'business',
  empresa: 'business',
  company: 'business',
  'persona juridica': 'business',
  'persona jurídica': 'business',
};

const fold = (v: string): string =>
  v
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** Países escritos con su nombre en vez del código de 2 letras. */
const COUNTRY_ALIASES: Record<string, string> = {
  espana: 'ES',
  spain: 'ES',
  portugal: 'PT',
  francia: 'FR',
  france: 'FR',
  andorra: 'AD',
  'reino unido': 'GB',
  'united kingdom': 'GB',
  alemania: 'DE',
  germany: 'DE',
  italia: 'IT',
  italy: 'IT',
};

interface ParsedRow {
  index: number;
  raw: Record<string, string>;
  /** input mapeado listo para validar (campos no vacíos). */
  mapped: Record<string, unknown>;
}

@Injectable()
export class ImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomersService,
    private readonly audit: AuditService,
    private readonly mappings: ImportColumnMappingsService,
  ) {}

  /** CSV de plantilla: las etiquetas del catálogo y una fila de ejemplo. */
  customersTemplate(): string {
    return buildTemplateCsv(CUSTOMER_IMPORT_FIELDS);
  }

  customersTemplateXlsx(): Promise<string> {
    return buildTemplateXlsx(CUSTOMER_IMPORT_FIELDS, 'Plantilla de importación: Inquilinos');
  }

  async previewCustomers(
    tenantId: string,
    csv: string,
    columnMap?: Record<string, string> | null,
  ): Promise<ImportCustomersPreviewDto> {
    const { columns, rows, mapping } = await this.parse(tenantId, csv, columnMap ?? null);
    const existing = await this.loadExistingKeys(tenantId, rows);

    const seenEmails = new Set<string>();
    const seenDocs = new Set<string>();
    const previewRows: ImportPreviewRowDto[] = rows.map((row) => {
      const parsed = CreateCustomerSchema.safeParse(row.mapped);
      if (!parsed.success) {
        return {
          index: row.index,
          raw: row.raw,
          status: 'error',
          errors: flattenZodErrors(parsed.error),
        };
      }
      const dupReason = this.duplicateReason(parsed.data, existing, seenEmails, seenDocs);
      return {
        index: row.index,
        raw: row.raw,
        status: dupReason ? 'duplicate' : 'valid',
        errors: [],
      };
    });

    return {
      columns,
      summary: {
        total: previewRows.length,
        valid: previewRows.filter((r) => r.status === 'valid').length,
        invalid: previewRows.filter((r) => r.status === 'error').length,
        duplicates: previewRows.filter((r) => r.status === 'duplicate').length,
      },
      rows: previewRows,
      mapping,
    };
  }

  async commitCustomers(args: {
    tenantId: string;
    userId: string;
    meta: RequestMeta;
    csv: string;
    onDuplicate: ImportDuplicatePolicy;
    columnMap?: Record<string, string> | null;
  }): Promise<ImportCustomersCommitDto> {
    const { columns, rows, mapping } = await this.parse(
      args.tenantId,
      args.csv,
      args.columnMap ?? null,
    );
    const existing = await this.loadExistingKeys(args.tenantId, rows);

    const seenEmails = new Set<string>();
    const seenDocs = new Set<string>();
    const results: ImportCommitRowResult[] = [];

    for (const row of rows) {
      const parsed = CreateCustomerSchema.safeParse(row.mapped);
      if (!parsed.success) {
        results.push({ index: row.index, status: 'error', errors: flattenZodErrors(parsed.error) });
        continue;
      }
      const dup = this.duplicateReason(parsed.data, existing, seenEmails, seenDocs);
      if (dup && args.onDuplicate === 'skip') {
        results.push({ index: row.index, status: 'skipped', errors: [dup] });
        continue;
      }
      try {
        const created = await this.customers.create({
          tenantId: args.tenantId,
          userId: args.userId,
          input: parsed.data,
          meta: args.meta,
          imported: true,
        });
        results.push({ index: row.index, status: 'created', id: created.id });
      } catch (err) {
        results.push({
          index: row.index,
          status: 'error',
          errors: [err instanceof Error ? err.message : 'Error desconocido'],
        });
      }
    }

    await this.mappings
      .remember({
        tenantId: args.tenantId,
        importer: IMPORTER,
        columns,
        mapping,
        userId: args.userId,
      })
      .catch(() => undefined);

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer.imported',
      entityType: 'Customer',
      entityId: args.tenantId,
      changes: {
        created: results.filter((r) => r.status === 'created').length,
        skipped: results.filter((r) => r.status === 'skipped').length,
        errors: results.filter((r) => r.status === 'error').length,
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return {
      summary: {
        created: results.filter((r) => r.status === 'created').length,
        skipped: results.filter((r) => r.status === 'skipped').length,
        errors: results.filter((r) => r.status === 'error').length,
      },
      rows: results,
    };
  }

  // --------------------------------------------------------------------------
  // Internos
  // --------------------------------------------------------------------------

  private async parse(
    tenantId: string,
    csv: string,
    columnMap: Record<string, string> | null,
  ): Promise<{ columns: string[]; rows: ParsedRow[]; mapping: ImportColumnMappingDto }> {
    const result = Papa.parse<Record<string, string>>(csv, {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (h) => h.trim(),
    });
    const columns = result.meta.fields ?? [];
    const records = result.data ?? [];
    const { fieldByColumn, mapping } = await this.mappings.resolve({
      tenantId,
      importer: IMPORTER,
      columns,
      records,
      fields: CUSTOMER_IMPORT_FIELDS,
      aliases: HEADER_ALIASES,
      columnMap,
    });
    const read = fieldReader(fieldByColumn);
    const fields = [...new Set(fieldByColumn.values())];

    const rows: ParsedRow[] = records.map((record, i) => {
      const mapped: Record<string, unknown> = {};
      for (const field of fields) {
        const value = read(record, field);
        if (!value) continue;
        if (field === 'customerType') {
          mapped.customerType = CUSTOMER_TYPE_ALIASES[value.toLowerCase()] ?? value;
        } else if (field === 'tags') {
          mapped.tags = value
            .split(/[;,]/)
            .map((t) => t.trim())
            .filter(Boolean);
        } else if (field === 'country') {
          mapped.country = COUNTRY_ALIASES[fold(value)] ?? value;
        } else {
          mapped[field] = value;
        }
      }
      return { index: i + 1, raw: record, mapped };
    });

    return { columns, rows, mapping };
  }

  /** Carga emails y documentos ya existentes en el tenant para detectar duplicados. */
  private async loadExistingKeys(
    tenantId: string,
    rows: ParsedRow[],
  ): Promise<{ emails: Set<string>; docs: Set<string> }> {
    const emails = new Set<string>();
    const docs = new Set<string>();
    for (const r of rows) {
      const email = typeof r.mapped.email === 'string' ? r.mapped.email.toLowerCase() : '';
      const doc = typeof r.mapped.documentNumber === 'string' ? r.mapped.documentNumber : '';
      if (email) emails.add(email);
      if (doc) docs.add(doc.toUpperCase());
    }
    if (emails.size === 0 && docs.size === 0) {
      return { emails: new Set(), docs: new Set() };
    }
    const found = await this.prisma.withTenant(
      (tx) =>
        tx.customer.findMany({
          where: {
            deletedAt: null,
            OR: [
              ...(emails.size ? [{ email: { in: [...emails] } }] : []),
              ...(docs.size ? [{ documentNumber: { in: [...docs] } }] : []),
            ],
          },
          select: { email: true, documentNumber: true },
        }),
      tenantId,
    );
    const existingEmails = new Set<string>();
    const existingDocs = new Set<string>();
    for (const c of found) {
      if (c.email) existingEmails.add(c.email.toLowerCase());
      if (c.documentNumber) existingDocs.add(c.documentNumber.toUpperCase());
    }
    return { emails: existingEmails, docs: existingDocs };
  }

  /** Devuelve el motivo de duplicado o null. Marca también duplicados dentro del propio fichero. */
  private duplicateReason(
    data: CreateCustomerInput,
    existing: { emails: Set<string>; docs: Set<string> },
    seenEmails: Set<string>,
    seenDocs: Set<string>,
  ): string | null {
    const email = data.email ? data.email.toLowerCase() : '';
    const doc = data.documentNumber ? data.documentNumber.toUpperCase() : '';
    let reason: string | null = null;
    if (email && (existing.emails.has(email) || seenEmails.has(email))) {
      reason = `Email duplicado: ${email}`;
    } else if (doc && (existing.docs.has(doc) || seenDocs.has(doc))) {
      reason = `Documento duplicado: ${doc}`;
    }
    if (email) seenEmails.add(email);
    if (doc) seenDocs.add(doc);
    return reason;
  }
}

function flattenZodErrors(error: {
  issues: { path: (string | number)[]; message: string }[];
}): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}
