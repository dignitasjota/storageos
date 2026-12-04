import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import { invalidateBilling } from './hooks';

import type { LegacyBalanceImportDto, LegacyBalanceUndoResultDto } from '@storageos/shared';

/** Saldos pendientes del sistema anterior: lotes importados, deshacer y recordatorios. */

const IMPORTS_KEY = ['legacy-balance-imports'] as const;

export function useLegacyBalanceImports(enabled = true) {
  return useQuery({
    queryKey: IMPORTS_KEY,
    queryFn: () => apiFetch<LegacyBalanceImportDto[]>('/imports/legacy-balances'),
    enabled,
  });
}

export function useUndoLegacyBalanceImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (importId: string) =>
      apiFetch<LegacyBalanceUndoResultDto>(`/imports/legacy-balances/${importId}/undo`, {
        method: 'POST',
      }),
    onSuccess: () => {
      invalidateBilling(qc);
      void qc.invalidateQueries({ queryKey: IMPORTS_KEY });
      void qc.invalidateQueries({ queryKey: ['contracts'] });
    },
  });
}

/** Activa (o pausa) los recordatorios de todos los saldos de un lote. */
export function useSetLegacyImportReminders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { importId: string; enabled: boolean }) =>
      apiFetch<{ updated: number }>(`/imports/legacy-balances/${args.importId}/reminders`, {
        method: 'POST',
        json: { enabled: args.enabled },
      }),
    onSuccess: () => {
      invalidateBilling(qc);
      void qc.invalidateQueries({ queryKey: IMPORTS_KEY });
    },
  });
}

/** Activa (o pausa) los recordatorios de un saldo. */
export function useSetInvoiceReminders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; enabled: boolean }) =>
      apiFetch<{ updated: number }>(`/invoices/${args.id}/reminders`, {
        method: 'POST',
        json: { enabled: args.enabled },
      }),
    onSuccess: () => {
      invalidateBilling(qc);
      void qc.invalidateQueries({ queryKey: IMPORTS_KEY });
    },
  });
}
