/**
 * Relación entre las columnas de un fichero de importación y los campos de cada
 * importador. Puro (sin Node ni navegador): lo usan el API y sus pruebas.
 */

/** Un campo que entiende un importador. */
export interface ImportFieldDef {
  /** Clave interna del campo (la que va en `columnMap`). */
  key: string;
  /** Nombre en la pantalla y cabecera de la plantilla. */
  label: string;
  /** Sin esta columna no se puede importar ninguna fila. */
  required: boolean;
  /** Valor de ejemplo para la plantilla. */
  example?: string;
  /** Qué valores admite (aparece en la plantilla y al relacionar columnas). */
  hint?: string;
  /**
   * Basta con uno de los campos que comparten este texto (p. ej. «Email o
   * documento del inquilino»). El texto es lo que se enseña si falta.
   */
  anyOf?: string;
}

/** Valor de `columnMap` para no importar una columna. */
export const IMPORT_COLUMN_IGNORE = '__ignore';

/** Máximo de columnas que se aceptan en un `columnMap`. */
export const IMPORT_COLUMN_MAP_MAX = 200;

/** De dónde sale la relación de una columna. */
export type ImportColumnMatchSource = 'manual' | 'saved' | 'alias';

export interface ImportColumnMatchDto {
  /** Cabecera tal como viene en el fichero. */
  column: string;
  /** Campo al que va, o null si no se importa. */
  field: string | null;
  source: ImportColumnMatchSource | null;
  /** Hasta 3 valores distintos de la columna, para reconocerla. */
  samples: string[];
}

export interface ImportMissingRequirementDto {
  /** Qué falta, en palabras («Código», «Email o documento del inquilino»). */
  label: string;
  /** Campos que lo cubrirían (uno basta). */
  fields: string[];
}

/** Cómo ha quedado la relación de columnas en una vista previa. */
export interface ImportColumnMappingDto {
  /** Catálogo de campos del importador. */
  fields: ImportFieldDef[];
  /** Cada columna del fichero, en su orden. */
  columns: ImportColumnMatchDto[];
  /** Columnas que no van a ningún campo. */
  unusedColumns: string[];
  /** Obligatorios sin columna. */
  missingRequired: ImportMissingRequirementDto[];
  /** Se ha usado la relación guardada de una importación anterior. */
  savedApplied: boolean;
  /** Relación completa que se ha usado (para enviarla en el commit). */
  columnMap: Record<string, string>;
}

/** Normaliza una cabecera: sin acentos, espacios, guiones bajos ni mayúsculas. */
export function normalizeImportHeader(h: string): string {
  return h
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[\s_]+/g, '');
}

/**
 * Versión más laxa: solo letras y números («Nº Contrato» → «ncontrato»,
 * «E-mail» → «email», «Ancho (m)» → «anchom»).
 */
export function looseImportHeader(h: string): string {
  return normalizeImportHeader(h.replace(/º/g, '')).replace(/[^a-z0-9]/g, '');
}

/**
 * Une los alias de un importador con los que salen de su catálogo: la clave y
 * la etiqueta de cada campo también valen como cabecera (así la plantilla, que
 * usa las etiquetas, se puede volver a importar sin tocarla).
 */
export function buildImportAliases<F extends string>(
  fields: readonly ImportFieldDef[],
  aliases: Record<string, F>,
): Record<string, F> {
  const out: Record<string, F> = {};
  for (const [alias, field] of Object.entries(aliases)) {
    out[looseImportHeader(alias)] = field;
    out[alias] = field;
  }
  // Clave y etiqueta del campo, por encima de cualquier alias.
  for (const f of fields) {
    const key = f.key as F;
    for (const text of [f.key, f.label]) {
      out[looseImportHeader(text)] = key;
      out[normalizeImportHeader(text)] = key;
    }
  }
  return out;
}

/** Campo de una cabecera por sus alias (null si no casa con ninguno). */
export function aliasFieldFor<F extends string>(
  header: string,
  aliases: Record<string, F>,
): F | null {
  return aliases[normalizeImportHeader(header)] ?? aliases[looseImportHeader(header)] ?? null;
}

/** Fallo de un `columnMap` que no se puede usar. */
export class ImportColumnMapError extends Error {
  constructor(
    public readonly code: 'invalid_column_map' | 'duplicate_column_map',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Comprueba un `columnMap`: cada destino es un campo del catálogo o «ignorar»
 * y ningún campo va a dos columnas. Las columnas que no están en el fichero se
 * descartan.
 */
export function cleanColumnMap(
  columnMap: Record<string, string>,
  columns: readonly string[],
  fields: readonly ImportFieldDef[],
): Record<string, string> {
  const keys = new Set(fields.map((f) => f.key));
  const present = new Set(columns);
  const used = new Map<string, string>();
  const out: Record<string, string> = {};
  for (const [column, target] of Object.entries(columnMap)) {
    if (!present.has(column)) continue;
    if (target !== IMPORT_COLUMN_IGNORE && !keys.has(target)) {
      throw new ImportColumnMapError(
        'invalid_column_map',
        `La columna «${column}» apunta a un campo que no existe (${target})`,
      );
    }
    if (target !== IMPORT_COLUMN_IGNORE) {
      const other = used.get(target);
      if (other) {
        const label = fields.find((f) => f.key === target)?.label ?? target;
        throw new ImportColumnMapError(
          'duplicate_column_map',
          `«${label}» está en dos columnas: «${other}» y «${column}»`,
        );
      }
      used.set(target, column);
    }
    out[column] = target;
  }
  return out;
}

/** Hasta `max` valores distintos y no vacíos de una columna. */
export function columnSamples(
  records: readonly Record<string, string>[],
  column: string,
  max = 3,
): string[] {
  const out: string[] = [];
  for (const r of records) {
    const v = (r[column] ?? '').trim();
    if (!v) continue;
    const short = v.length > 60 ? `${v.slice(0, 57)}…` : v;
    if (!out.includes(short)) out.push(short);
    if (out.length >= max) break;
  }
  return out;
}

/** Requisitos (obligatorios y grupos «uno de») que no tienen columna. */
export function missingImportRequirements(
  fields: readonly ImportFieldDef[],
  assigned: ReadonlySet<string>,
): ImportMissingRequirementDto[] {
  const out: ImportMissingRequirementDto[] = [];
  const groups = new Map<string, string[]>();
  for (const f of fields) {
    if (f.anyOf) {
      const list = groups.get(f.anyOf) ?? [];
      list.push(f.key);
      groups.set(f.anyOf, list);
    } else if (f.required && !assigned.has(f.key)) {
      out.push({ label: f.label, fields: [f.key] });
    }
  }
  for (const [label, keys] of groups) {
    if (!keys.some((k) => assigned.has(k))) out.push({ label, fields: keys });
  }
  return out;
}

/**
 * Relaciona las columnas del fichero con los campos. Manda el `columnMap`
 * (columna → campo o «ignorar»); el resto de columnas se casan por alias, sin
 * repetir un campo ya tomado (si dos columnas casan con el mismo, la primera).
 */
export function matchImportColumns<F extends string>(args: {
  columns: readonly string[];
  records: readonly Record<string, string>[];
  fields: readonly ImportFieldDef[];
  aliases: Record<string, F>;
  columnMap?: Record<string, string> | null;
  /** Cómo marcar lo que viene del `columnMap`. */
  mapSource?: 'manual' | 'saved';
}): { fieldByColumn: Map<string, F>; mapping: ImportColumnMappingDto } {
  const columnMap = args.columnMap ? cleanColumnMap(args.columnMap, args.columns, args.fields) : {};
  const mapSource = args.mapSource ?? 'manual';
  const fieldByColumn = new Map<string, F>();
  const source = new Map<string, ImportColumnMatchSource>();
  const taken = new Set<string>();

  for (const column of args.columns) {
    const target = columnMap[column];
    if (target && target !== IMPORT_COLUMN_IGNORE) {
      fieldByColumn.set(column, target as F);
      source.set(column, mapSource);
      taken.add(target);
    }
  }
  for (const column of args.columns) {
    if (column in columnMap) continue;
    const field = aliasFieldFor(column, args.aliases);
    if (!field || taken.has(field)) continue;
    fieldByColumn.set(column, field);
    source.set(column, 'alias');
    taken.add(field);
  }

  // Orden del fichero (los del columnMap se metieron antes).
  const ordered = new Map<string, F>();
  for (const column of args.columns) {
    const field = fieldByColumn.get(column);
    if (field) ordered.set(column, field);
  }

  const effective: Record<string, string> = {};
  const columns: ImportColumnMatchDto[] = args.columns.map((column) => {
    const field = ordered.get(column) ?? null;
    effective[column] = field ?? IMPORT_COLUMN_IGNORE;
    return {
      column,
      field,
      source: field ? (source.get(column) ?? null) : null,
      samples: columnSamples(args.records, column),
    };
  });

  return {
    fieldByColumn: ordered,
    mapping: {
      fields: args.fields.map((f) => ({ ...f })),
      columns,
      unusedColumns: columns.filter((c) => !c.field).map((c) => c.column),
      missingRequired: missingImportRequirements(args.fields, taken),
      savedApplied: Object.keys(columnMap).length > 0 && mapSource === 'saved',
      columnMap: effective,
    },
  };
}

/**
 * Huella de un juego de cabeceras para recordar su relación: las mismas
 * cabeceras (en cualquier orden y con otras mayúsculas) dan la misma huella.
 */
export function importHeadersKey(columns: readonly string[]): string {
  return [...new Set(columns.map(normalizeImportHeader).filter(Boolean))].sort().join('|');
}
