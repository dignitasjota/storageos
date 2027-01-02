import type { ImportColumnMappingDto } from './columns';

export type ImportRowStatus = 'valid' | 'error' | 'duplicate';

export interface ImportPreviewRowDto {
  /** Número de fila en el CSV (1 = primera fila de datos, sin contar cabecera). */
  index: number;
  /** Valores crudos de la fila, por columna. */
  raw: Record<string, string>;
  status: ImportRowStatus;
  /** Mensajes de validación (solo si status = 'error'). */
  errors: string[];
}

export interface ImportPreviewSummary {
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
}

export interface ImportCustomersPreviewDto {
  /** Cabeceras detectadas en el CSV. */
  columns: string[];
  summary: ImportPreviewSummary;
  rows: ImportPreviewRowDto[];
  /** Cómo ha casado cada columna con los campos del importador. */
  mapping?: ImportColumnMappingDto;
}

export type ImportCommitRowStatus = 'created' | 'skipped' | 'error';

export interface ImportCommitRowResult {
  index: number;
  status: ImportCommitRowStatus;
  /** id del cliente creado (solo si status = 'created'). */
  id?: string;
  errors?: string[];
}

export interface ImportCommitSummary {
  created: number;
  skipped: number;
  errors: number;
}

export interface ImportCustomersCommitDto {
  summary: ImportCommitSummary;
  rows: ImportCommitRowResult[];
}

/** Alias genéricos: la forma de preview/commit es idéntica para todas las entidades. */
export interface ImportPreviewDto {
  columns: string[];
  summary: ImportPreviewSummary;
  rows: ImportPreviewRowDto[];
  /** Cómo ha casado cada columna con los campos del importador. */
  mapping?: ImportColumnMappingDto;
  /** Este mismo fichero ya se importó (y no se ha deshecho). */
  repeatedFile?: { createdAt: string; created: number };
}

export interface ImportCommitDto {
  summary: ImportCommitSummary;
  rows: ImportCommitRowResult[];
  /** El lote, para deshacerlo. Solo en los importadores que lo admiten. */
  undoBatchId?: string;
}

export interface ImportUndoResultDto {
  undone: number;
  /** Lo que no se ha podido quitar porque ya se está usando. */
  kept: { id: string; reason: string }[];
}

/** Plantilla de un importador: CSV siempre y, si se pide, Excel en base64. */
export interface ImportTemplateDto {
  csv: string;
  /** XLSX en base64 (con `?format=xlsx`). */
  xlsx?: string;
}

/** Relación de columnas recordada por el negocio. */
export interface ImportColumnMappingSavedDto {
  id: string;
  importer: string;
  /** Cabeceras del fichero con el que se guardó. */
  headers: string[];
  updatedAt: string;
}
