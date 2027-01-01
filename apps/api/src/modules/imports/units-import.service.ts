import { Injectable } from '@nestjs/common';
import {
  CreateUnitSchema,
  type ImportCommitDto,
  type ImportDuplicatePolicy,
  type ImportPreviewDto,
  type ImportFieldKey,
  UNIT_IMPORT_FIELDS,
} from '@storageos/shared';

import { PrismaService } from '../database/prisma.service';
import { UnitsService } from '../facilities/units.service';

import { ImportColumnMappingsService } from './import-column-mappings.service';
import {
  buildPreview,
  facilitiesByName,
  flattenZodErrors,
  parseDecimal,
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
const IMPORTER = 'units';

type UnitField = ImportFieldKey<typeof UNIT_IMPORT_FIELDS>;

const UNIT_ALIASES: Record<string, UnitField> = {
  facility: 'facility',
  local: 'facility',
  nombrelocal: 'facility',
  sede: 'facility',
  unittype: 'unitType',
  tipo: 'unitType',
  tipotrastero: 'unitType',
  tipounidad: 'unitType',
  code: 'code',
  codigo: 'code',
  referencia: 'code',
  ref: 'code',
  widthm: 'widthM',
  ancho: 'widthM',
  depthm: 'depthM',
  fondo: 'depthM',
  profundidad: 'depthM',
  largo: 'depthM',
  heightm: 'heightM',
  alto: 'heightM',
  altura: 'heightM',
  basepricemonthly: 'basePriceMonthly',
  precio: 'basePriceMonthly',
  preciomensual: 'basePriceMonthly',
  preciobase: 'basePriceMonthly',
  notes: 'notes',
  notas: 'notes',
  observaciones: 'notes',
  // Nombres habituales de otros programas (SpaceManager y similares).
  centro: 'facility',
  site: 'facility',
  store: 'facility',
  location: 'facility',
  almacen: 'facility',
  instalacion: 'facility',
  tipodetrastero: 'unitType',
  unittypename: 'unitType',
  tamano: 'unitType',
  size: 'unitType',
  categoria: 'unitType',
  unit: 'code',
  unitno: 'code',
  unitnumber: 'code',
  unidad: 'code',
  nunidad: 'code',
  numerounidad: 'code',
  numero: 'code',
  trastero: 'code',
  ntrastero: 'code',
  width: 'widthM',
  anchom: 'widthM',
  depth: 'depthM',
  length: 'depthM',
  fondom: 'depthM',
  height: 'heightM',
  altom: 'heightM',
  tarifa: 'basePriceMonthly',
  rate: 'basePriceMonthly',
  monthlyrate: 'basePriceMonthly',
  rent: 'basePriceMonthly',
  cuota: 'basePriceMonthly',
  pvp: 'basePriceMonthly',
  comentarios: 'notes',
  // Solo la superficie (SpaceManager y otros dan los m², no las medidas).
  aream2: 'areaM2',
  areasqm: 'areaM2',
  superficiem: 'areaM2',
  area: 'areaM2',
  superficie: 'areaM2',
  superficiem2: 'areaM2',
  m2: 'areaM2',
  metros: 'areaM2',
  metroscuadrados: 'areaM2',
  sqm: 'areaM2',
  squaremeters: 'areaM2',
  squaremetres: 'areaM2',
  unitarea: 'areaM2',
  sizem2: 'areaM2',
};

/** Alto por defecto cuando el fichero no lo trae (m). */
const DEFAULT_HEIGHT_M = 2.5;

interface UnitsCtx {
  facilityByName: Map<string, string>;
  ambiguousFacilities: Set<string>;
  unitTypeByName: Map<string, string>;
  existingKeys: Set<string>;
  seen: Set<string>;
  tenantId: string;
  userId: string;
  meta: RequestMeta;
}

@Injectable()
export class UnitsImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly units: UnitsService,
    private readonly mappings: ImportColumnMappingsService,
  ) {}

  template(): string {
    return buildTemplateCsv(UNIT_IMPORT_FIELDS);
  }

  templateXlsx(): Promise<string> {
    return buildTemplateXlsx(UNIT_IMPORT_FIELDS, 'Plantilla de importación: Trasteros');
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
      fields: UNIT_IMPORT_FIELDS,
      aliases: UNIT_ALIASES,
      columnMap: columnMap ?? null,
    });
  }

  private async prepare(tenantId: string, userId: string, meta: RequestMeta): Promise<UnitsCtx> {
    const [facilities, unitTypes, units] = await this.prisma.withTenant(
      (tx) =>
        Promise.all([
          tx.facility.findMany({ where: { deletedAt: null }, select: { id: true, name: true } }),
          tx.unitType.findMany({ select: { id: true, name: true } }),
          tx.unit.findMany({ select: { facilityId: true, code: true } }),
        ]),
      tenantId,
    );
    const { byName: facilityByName, ambiguous: ambiguousFacilities } = facilitiesByName(facilities);
    const unitTypeByName = new Map(unitTypes.map((t) => [t.name.trim().toLowerCase(), t.id]));
    const existingKeys = new Set(units.map((u) => `${u.facilityId}::${u.code.toUpperCase()}`));
    return {
      facilityByName,
      ambiguousFacilities,
      unitTypeByName,
      existingKeys,
      seen: new Set(),
      tenantId,
      userId,
      meta,
    };
  }

  private makeEvaluator(fieldByColumn: Map<string, UnitField>, ctx: UnitsCtx): RowEvaluator {
    return (raw): RowEval => {
      const get = (field: UnitField): string => {
        for (const [col, f] of fieldByColumn) if (f === field) return (raw[col] ?? '').trim();
        return '';
      };

      const facilityName = get('facility');
      const unitTypeName = get('unitType');
      const errors: string[] = [];

      const facilityId = facilityName
        ? ctx.facilityByName.get(facilityName.toLowerCase())
        : undefined;
      if (!facilityName) errors.push('facility: falta el local');
      else if (ctx.ambiguousFacilities.has(facilityName.toLowerCase())) {
        errors.push(
          `facility: hay varios locales llamados "${facilityName}", cambia uno de nombre`,
        );
      } else if (!facilityId) errors.push(`facility: local no encontrado "${facilityName}"`);

      const unitTypeId = unitTypeName
        ? ctx.unitTypeByName.get(unitTypeName.toLowerCase())
        : undefined;
      if (!unitTypeName) errors.push('unitType: falta el tipo de trastero');
      else if (!unitTypeId) errors.push(`unitType: tipo no encontrado "${unitTypeName}"`);

      if (errors.length) return { status: 'error', errors };

      // Medidas: mandan ancho y fondo; si no vienen, la superficie se reparte
      // en un cuadrado (ancho = fondo = √m², 2 decimales). Sin alto, 2,5 m.
      let widthM = parseDecimal(get('widthM'));
      let depthM = parseDecimal(get('depthM'));
      if (widthM == null && depthM == null) {
        const area = parseDecimal(get('areaM2').replace(/\s*m(²|2)\s*$/i, ''));
        if (area != null && area > 0) {
          const side = Math.round(Math.sqrt(area) * 100) / 100;
          widthM = side;
          depthM = side;
        } else if (get('areaM2')) {
          return {
            status: 'error',
            errors: ['areaM2: la superficie debe ser un número mayor que 0'],
          };
        } else {
          return {
            status: 'error',
            errors: ['Medidas: indica el ancho y el fondo, o la superficie (m²)'],
          };
        }
      }
      const priceErrors: string[] = [];
      const basePriceMonthly = readAmount(get('basePriceMonthly'), 'precio', priceErrors);
      if (priceErrors.length) return { status: 'error', errors: priceErrors };

      const candidate = {
        facilityId,
        unitTypeId,
        code: get('code'),
        widthM: widthM ?? undefined,
        depthM: depthM ?? undefined,
        heightM: parseDecimal(get('heightM')) ?? DEFAULT_HEIGHT_M,
        basePriceMonthly,
        notes: get('notes') || undefined,
      };
      const parsed = CreateUnitSchema.safeParse(candidate);
      if (!parsed.success) {
        return { status: 'error', errors: flattenZodErrors(parsed.error) };
      }

      const key = `${facilityId}::${parsed.data.code.toUpperCase()}`;
      const duplicate = ctx.existingKeys.has(key) || ctx.seen.has(key);
      ctx.seen.add(key);

      return {
        status: duplicate ? 'duplicate' : 'valid',
        errors: duplicate ? [`Código duplicado en el local: ${parsed.data.code}`] : [],
        create: () =>
          this.units
            .create({
              tenantId: ctx.tenantId,
              userId: ctx.userId,
              input: parsed.data,
              meta: ctx.meta,
            })
            .then((u) => u.id),
      };
    };
  }
}
