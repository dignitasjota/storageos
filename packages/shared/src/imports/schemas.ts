import { z } from 'zod';

import { IMPORT_COLUMN_MAP_MAX } from './columns';

/** Tamaño máximo del CSV en texto (~2 MB). Evita payloads abusivos. */
const csvText = z.string().min(1).max(2_000_000);

export const ImportDuplicatePolicyEnum = z.enum(['skip', 'create']);
export type ImportDuplicatePolicy = z.infer<typeof ImportDuplicatePolicyEnum>;

/**
 * Formato del contenido enviado en `csv`. Con `xlsx`, el campo `csv` transporta
 * el fichero XLSX en base64 (el backend lo convierte a CSV con exceljs antes de
 * procesarlo). Default `csv` = texto plano, retrocompatible.
 */
export const ImportFormatEnum = z.enum(['csv', 'xlsx']);
export type ImportFormat = z.infer<typeof ImportFormatEnum>;

/**
 * Relación de columnas elegida por el usuario: cabecera del fichero → clave del
 * campo o `'__ignore'` (no importar). Manda sobre los alias.
 */
export const ImportColumnMapSchema = z
  .record(z.string().max(200), z.string().min(1).max(64))
  .refine((m) => Object.keys(m).length <= IMPORT_COLUMN_MAP_MAX, {
    message: `Como mucho ${IMPORT_COLUMN_MAP_MAX} columnas`,
  });
export type ImportColumnMap = z.infer<typeof ImportColumnMapSchema>;

export const ImportCustomersPreviewSchema = z.object({
  csv: csvText,
  columnMap: ImportColumnMapSchema.optional(),
});
export type ImportCustomersPreviewInput = z.infer<typeof ImportCustomersPreviewSchema>;

export const ImportCustomersCommitSchema = z.object({
  csv: csvText,
  /** Qué hacer con filas cuyo email/documento ya existe. Default: omitir. */
  onDuplicate: ImportDuplicatePolicyEnum.default('skip'),
  columnMap: ImportColumnMapSchema.optional(),
});
export type ImportCustomersCommitInput = z.infer<typeof ImportCustomersCommitSchema>;

/** Schemas genéricos reutilizables por cualquier entidad importable (trasteros, contratos…). */
export const ImportPreviewSchema = z.object({
  csv: csvText,
  format: ImportFormatEnum.default('csv'),
  columnMap: ImportColumnMapSchema.optional(),
});
export type ImportPreviewInput = z.infer<typeof ImportPreviewSchema>;

export const ImportCommitSchema = z.object({
  csv: csvText,
  format: ImportFormatEnum.default('csv'),
  onDuplicate: ImportDuplicatePolicyEnum.default('skip'),
  columnMap: ImportColumnMapSchema.optional(),
});
export type ImportCommitInput = z.infer<typeof ImportCommitSchema>;

/** Formato de la plantilla descargable. */
export const ImportTemplateQuerySchema = z.object({
  format: z.enum(['csv', 'xlsx']).default('csv'),
});
