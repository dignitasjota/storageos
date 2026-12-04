import { useMutation, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type {
  ImportColumnMap,
  ImportCommitDto,
  ImportDuplicatePolicy,
  ImportFormat,
  ImportPreviewDto,
  ImportTemplateDto,
} from '@storageos/shared';

export type ImportEntity =
  | 'customers'
  | 'units'
  | 'contracts'
  | 'sepa-mandates'
  | 'expenses'
  | 'leads'
  | 'legacy-balances'
  | 'legacy-invoices';

/** Query keys a invalidar tras importar cada entidad. */
const INVALIDATE_KEYS: Record<ImportEntity, string[]> = {
  customers: ['customers'],
  units: ['units'],
  contracts: ['contracts'],
  'sepa-mandates': ['sepa'],
  expenses: ['expenses'],
  leads: ['leads'],
  'legacy-balances': ['invoices'],
  'legacy-invoices': ['legacy-invoices'],
};

export function useImportPreview(entity: ImportEntity) {
  return useMutation({
    mutationFn: (args: {
      csv: string;
      format: ImportFormat;
      columnMap?: ImportColumnMap;
      /** «Programa de origen» (importadores de la migración). */
      source?: string;
    }) =>
      apiFetch<ImportPreviewDto>(`/imports/${entity}/preview`, {
        method: 'POST',
        json: args,
      }),
  });
}

export function useImportCommit(entity: ImportEntity) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      csv: string;
      format: ImportFormat;
      onDuplicate: ImportDuplicatePolicy;
      columnMap?: ImportColumnMap;
      source?: string;
      /** Opciones propias del importador (p. ej. crear los saldos del histórico). */
      [extra: string]: unknown;
    }) =>
      apiFetch<ImportCommitDto>(`/imports/${entity}/commit`, {
        method: 'POST',
        json: args,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INVALIDATE_KEYS[entity] });
    },
  });
}

/**
 * Descarga la plantilla de la entidad: CSV o Excel (con una hoja de
 * instrucciones). `filename` lleva la extensión del CSV; para Excel se cambia.
 */
export async function downloadImportTemplate(
  entity: ImportEntity,
  filename: string,
  format: ImportFormat = 'csv',
): Promise<void> {
  const tpl = await apiFetch<ImportTemplateDto>(
    `/imports/${entity}/template${format === 'xlsx' ? '?format=xlsx' : ''}`,
  );
  let blob: Blob;
  let name = filename;
  if (format === 'xlsx' && tpl.xlsx) {
    const binary = atob(tpl.xlsx);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    blob = new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    name = filename.replace(/\.csv$/i, '') + '.xlsx';
  } else {
    // BOM para que Excel lea bien los acentos del CSV.
    blob = new Blob([String.fromCharCode(0xfeff) + tpl.csv], { type: 'text/csv;charset=utf-8;' });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
