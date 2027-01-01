import {
  aliasFieldFor,
  buildImportAliases,
  IMPORT_COLUMN_IGNORE,
  normalizeImportHeader,
  type ImportColumnMappingDto,
  type ImportCommitDto,
  type ImportCommitRowResult,
  type ImportDuplicatePolicy,
  type ImportFieldDef,
  type ImportFormat,
  type ImportPreviewDto,
  type ImportPreviewRowDto,
  type ImportRowStatus,
  parseLegacyAmount,
} from '@storageos/shared';
import ExcelJS from 'exceljs';
import Papa from 'papaparse';

import { normalizeOpenXmlPackage } from './openxml-normalize';
import { assertXlsxSize, MAX_XLSX_UNCOMPRESSED_BYTES } from './zip-guard';

/** Resultado de evaluar una fila: estado + errores + (si procede) la acción de creación. */
export interface RowEval {
  status: ImportRowStatus;
  errors: string[];
  /** Crea la entidad y devuelve su id. Ausente cuando status = 'error'. */
  create?: () => Promise<string>;
}

export type RowEvaluator = (raw: Record<string, string>, index: number) => RowEval;

/** Valor de celda de exceljs → texto plano (resuelve fórmulas, fechas, hyperlinks…). */
export function cellToText(value: ExcelJS.CellValue): string {
  if (value == null) return '';
  if (value instanceof Date) {
    // Fecha → YYYY-MM-DD (los importadores ya normalizan formatos).
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'object') {
    const v = value as { text?: string; result?: unknown; richText?: { text: string }[] };
    if (typeof v.text === 'string') return v.text;
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
    if (v.result != null) return String(v.result);
    return '';
  }
  return String(value);
}

const toArrayBuffer = (buffer: Buffer) =>
  buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;

/**
 * Abre un XLSX con exceljs. Si no puede (los Excel del OpenXML SDK, con el
 * prefijo `x:` y destinos absolutos), lo normaliza y lo vuelve a intentar.
 */
export async function loadWorkbook(
  buffer: Buffer,
  maxBytes = MAX_XLSX_UNCOMPRESSED_BYTES,
): Promise<ExcelJS.Workbook> {
  await assertXlsxSize(buffer, maxBytes);
  const wb = new ExcelJS.Workbook();
  let failure: unknown = null;
  try {
    await wb.xlsx.load(toArrayBuffer(buffer));
    // Sin hojas leídas también puede ser un paquete que exceljs no entiende.
    if (wb.worksheets.length > 0) return wb;
  } catch (err) {
    failure = err;
  }
  const normalized = await normalizeOpenXmlPackage(buffer);
  if (!normalized) {
    if (failure) throw failure;
    return wb;
  }
  const retry = new ExcelJS.Workbook();
  await retry.xlsx.load(toArrayBuffer(normalized));
  return retry;
}

/**
 * Convierte un XLSX (base64) a CSV usando la PRIMERA hoja. La primera fila no
 * vacía se toma como cabecera. Se reusa `Papa.unparse` para escapar igual que
 * un CSV normal → el resto del pipeline (`parseRaw` + alias) no cambia.
 */
export async function xlsxBase64ToCsv(base64: string): Promise<string> {
  const wb = await loadWorkbook(Buffer.from(base64, 'base64'));
  const ws = wb.worksheets[0];
  if (!ws) return '';
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    // row.values es 1-indexado (índice 0 = undefined); recorremos por columna.
    const count = Math.max(row.cellCount, (row.values as unknown[]).length - 1);
    for (let col = 1; col <= count; col++) {
      cells.push(cellToText(row.getCell(col).value).trim());
    }
    // Salta filas totalmente vacías.
    if (cells.some((c) => c !== '')) rows.push(cells);
  });
  if (rows.length === 0) return '';
  return Papa.unparse(rows);
}

/**
 * Todas las hojas de un XLSX como filas de texto (las filas vacías fuera). Lo
 * usa la importación de los Excel de Search Console, que trae varias pestañas.
 */
export async function xlsxSheets(
  buffer: Buffer,
  maxBytes?: number,
): Promise<{ name: string; rows: string[][] }[]> {
  const wb = await loadWorkbook(buffer, maxBytes);
  return wb.worksheets.map((ws) => {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const cells: string[] = [];
      const count = Math.max(row.cellCount, (row.values as unknown[]).length - 1);
      for (let col = 1; col <= count; col++) {
        cells.push(cellToText(row.getCell(col).value).trim());
      }
      if (cells.some((c) => c !== '')) rows.push(cells);
    });
    return { name: ws.name, rows };
  });
}

/**
 * Normaliza el contenido de importación a CSV: si `format` es `xlsx`, `content`
 * es el XLSX en base64 y se convierte; si es `csv`, se devuelve tal cual.
 */
export async function resolveImportCsv(content: string, format: ImportFormat): Promise<string> {
  return format === 'xlsx' ? xlsxBase64ToCsv(content) : content;
}

/** Parser CSV genérico (cabecera + filas), tolerante a comillas y comas internas. */
export function parseRaw(csv: string): { columns: string[]; records: Record<string, string>[] } {
  const result = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.trim(),
  });
  return { columns: result.meta.fields ?? [], records: result.data ?? [] };
}

/** Normaliza una cabecera para casarla con alias (sin acentos, espacios ni mayúsculas). */
export function normalizeHeader(h: string): string {
  return normalizeImportHeader(h);
}

/**
 * Casa las cabeceras del CSV con campos canónicos vía alias. Con `columnMap`
 * (cabecera → campo o `'__ignore'`) manda lo elegido por el usuario y el resto
 * se casa por alias sin repetir un campo ya asignado.
 */
export function resolveColumns<F extends string>(
  columns: string[],
  aliases: Record<string, F>,
  columnMap?: Record<string, string> | null,
): Map<string, F> {
  const valid = new Set<string>(Object.values(aliases));
  const map = new Map<string, F>();
  const taken = new Set<string>();
  if (columnMap) {
    for (const col of columns) {
      const target = columnMap[col];
      if (target && target !== IMPORT_COLUMN_IGNORE && valid.has(target) && !taken.has(target)) {
        map.set(col, target as F);
        taken.add(target);
      }
    }
  }
  for (const col of columns) {
    if (columnMap && col in columnMap) continue;
    const field = aliasFieldFor(col, aliases);
    if (field && !taken.has(field)) {
      map.set(col, field);
      taken.add(field);
    }
  }
  const ordered = new Map<string, F>();
  for (const col of columns) {
    const field = map.get(col);
    if (field) ordered.set(col, field);
  }
  return ordered;
}

/** Alias de un importador más los de su catálogo (clave y etiqueta de cada campo). */
export function importAliases<F extends string>(
  fields: readonly ImportFieldDef[],
  aliases: Record<string, F>,
): Record<string, F> {
  return buildImportAliases(fields, aliases);
}

/** Lee el valor de un campo en una fila según la relación de columnas. */
export function fieldReader<F extends string>(
  fieldByColumn: Map<string, F>,
): (raw: Record<string, string>, field: F) => string {
  const columnByField = new Map<F, string>();
  for (const [col, f] of fieldByColumn) if (!columnByField.has(f)) columnByField.set(f, col);
  return (raw, field) => {
    const col = columnByField.get(field);
    return col ? (raw[col] ?? '').trim() : '';
  };
}

/** Plantilla CSV de un importador: etiquetas como cabecera y una fila de ejemplo. */
export function buildTemplateCsv(fields: readonly ImportFieldDef[]): string {
  return Papa.unparse({
    fields: fields.map((f) => f.label),
    data: [fields.map((f) => f.example ?? '')],
  });
}

/**
 * Plantilla Excel (base64): hoja «Datos» con las cabeceras (obligatorias en
 * negrita y con fondo) y una fila de ejemplo, y hoja «Instrucciones» con qué es
 * cada columna. Se importa la primera hoja, así que vale tal cual.
 */
export async function buildTemplateXlsx(
  fields: readonly ImportFieldDef[],
  title: string,
): Promise<string> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'TrasterOS';
  const data = wb.addWorksheet('Datos');
  data.addRow(fields.map((f) => f.label));
  data.addRow(fields.map((f) => f.example ?? ''));
  const header = data.getRow(1);
  fields.forEach((f, i) => {
    const cell = header.getCell(i + 1);
    cell.font = { bold: true };
    if (f.required || f.anyOf) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE68A' } };
    }
    data.getColumn(i + 1).width = Math.max(14, Math.min(40, f.label.length + 6));
  });
  data.views = [{ state: 'frozen', ySplit: 1 }];

  const help = wb.addWorksheet('Instrucciones');
  help.addRow([title]).font = { bold: true, size: 14 };
  help.addRow([
    'Rellena la hoja «Datos»: una fila por registro. Borra la fila de ejemplo. Las columnas con fondo amarillo son obligatorias. Si tu programa exporta otros nombres de columna, súbelo tal cual: al importar podrás relacionar cada columna con su campo.',
  ]);
  help.addRow([]);
  help.addRow(['Columna', 'Obligatoria', 'Qué poner', 'Ejemplo']).font = { bold: true };
  for (const f of fields) {
    help.addRow([
      f.label,
      f.required ? 'Sí' : f.anyOf ? `Una de: ${f.anyOf}` : 'No',
      f.hint ?? '',
      f.example ?? '',
    ]);
  }
  help.getColumn(1).width = 28;
  help.getColumn(2).width = 34;
  help.getColumn(3).width = 52;
  help.getColumn(4).width = 28;
  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer).toString('base64');
}

/**
 * Locales por nombre (en minúsculas). Un nombre repetido no se puede resolver:
 * va en `ambiguous` para que la fila diga por qué falla en vez de caer en uno.
 */
export function facilitiesByName(facilities: { id: string; name: string }[]): {
  byName: Map<string, string>;
  ambiguous: Set<string>;
} {
  const byName = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const f of facilities) {
    const key = f.name.trim().toLowerCase();
    if (byName.has(key)) ambiguous.add(key);
    byName.set(key, f.id);
  }
  for (const key of ambiguous) byName.delete(key);
  return { byName, ambiguous };
}

export function flattenZodErrors(error: {
  issues: { path: (string | number)[]; message: string }[];
}): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}

/**
 * Importe de una celda («1.250», «1.250,00», «120 €»). Vacío = sin dato; un
 * texto que no se entiende es un error de la fila, nunca un 0.
 */
export function readAmount(text: string, label: string, errors: string[]): number | undefined {
  if (!text.trim()) return undefined;
  const amount = parseLegacyAmount(text);
  if (amount === null) errors.push(`${label}: «${text}» no es un importe`);
  return amount ?? undefined;
}

/**
 * Convierte un decimal en texto (admite coma decimal española) a número, o null.
 * Para medidas y porcentajes: en un importe, «1.250» son mil (`readAmount`).
 */
export function parseDecimal(value: string | undefined): number | null {
  if (!value) return null;
  const n = Number(value.trim().replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** Normaliza una fecha a YYYY-MM-DD (admite DD/MM/YYYY). Devuelve la entrada si no encaja. */
export function normalizeDate(value: string | undefined): string {
  const v = (value ?? '').trim();
  const dmy = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(v);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return v;
}

/** Construye la vista previa (dry-run) ejecutando el evaluador por fila. */
export function buildPreview(
  columns: string[],
  records: Record<string, string>[],
  evaluate: RowEvaluator,
  mapping?: ImportColumnMappingDto,
): ImportPreviewDto {
  const rows: ImportPreviewRowDto[] = records.map((raw, i) => {
    const ev = evaluate(raw, i);
    return { index: i + 1, raw, status: ev.status, errors: ev.errors };
  });
  return {
    columns,
    summary: {
      total: rows.length,
      valid: rows.filter((r) => r.status === 'valid').length,
      invalid: rows.filter((r) => r.status === 'error').length,
      duplicates: rows.filter((r) => r.status === 'duplicate').length,
    },
    rows,
    ...(mapping ? { mapping } : {}),
  };
}

/** Ejecuta la importación real respetando la política de duplicados. */
export async function runCommit(
  records: Record<string, string>[],
  evaluate: RowEvaluator,
  onDuplicate: ImportDuplicatePolicy,
): Promise<ImportCommitDto> {
  const results: ImportCommitRowResult[] = [];
  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    if (!raw) continue;
    const ev = evaluate(raw, i);
    if (ev.status === 'error' || !ev.create) {
      results.push({ index: i + 1, status: 'error', errors: ev.errors });
      continue;
    }
    if (ev.status === 'duplicate' && onDuplicate === 'skip') {
      results.push({ index: i + 1, status: 'skipped', errors: ev.errors });
      continue;
    }
    try {
      const id = await ev.create();
      results.push({ index: i + 1, status: 'created', id });
    } catch (err) {
      results.push({
        index: i + 1,
        status: 'error',
        errors: [err instanceof Error ? err.message : 'Error desconocido'],
      });
    }
  }
  return {
    summary: {
      created: results.filter((r) => r.status === 'created').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      errors: results.filter((r) => r.status === 'error').length,
    },
    rows: results,
  };
}
