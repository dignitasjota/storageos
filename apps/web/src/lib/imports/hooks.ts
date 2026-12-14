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
  | 'legacy-invoices'
  | 'blog-posts';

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
  'blog-posts': ['blog-posts'],
};

/**
 * A dónde manda el asistente sus peticiones. Por defecto, `/imports/<entidad>`
 * con la sesión del negocio; el panel admin pasa su ruta y su `fetch`.
 */
export interface ImportApi {
  basePath: string;
  fetch: <T>(path: string, options?: { method?: string; json?: unknown }) => Promise<T>;
  /** Query keys a refrescar tras importar. */
  invalidate?: readonly (readonly unknown[])[];
}

function apiOf(entity: ImportEntity, api?: ImportApi): ImportApi {
  return (
    api ?? {
      basePath: `/imports/${entity}`,
      fetch: (path, options) => apiFetch(path, options),
      invalidate: [INVALIDATE_KEYS[entity]],
    }
  );
}

export function useImportPreview(entity: ImportEntity, custom?: ImportApi) {
  const api = apiOf(entity, custom);
  return useMutation({
    mutationFn: (args: {
      csv: string;
      format: ImportFormat;
      columnMap?: ImportColumnMap;
      /** «Programa de origen» (importadores de la migración). */
      source?: string;
    }) =>
      api.fetch<ImportPreviewDto>(`${api.basePath}/preview`, {
        method: 'POST',
        json: args,
      }),
  });
}

export function useImportCommit(entity: ImportEntity, custom?: ImportApi) {
  const qc = useQueryClient();
  const api = apiOf(entity, custom);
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
      api.fetch<ImportCommitDto>(`${api.basePath}/commit`, {
        method: 'POST',
        json: args,
      }),
    onSuccess: () => {
      for (const queryKey of api.invalidate ?? []) void qc.invalidateQueries({ queryKey });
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
  custom?: ImportApi,
): Promise<void> {
  const api = apiOf(entity, custom);
  const tpl = await api.fetch<ImportTemplateDto>(
    `${api.basePath}/template${format === 'xlsx' ? '?format=xlsx' : ''}`,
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
