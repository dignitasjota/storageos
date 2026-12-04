import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type {
  CustomerLegacyInvoicesDto,
  LegacyInvoiceBalancesResultDto,
  LegacyInvoiceBatchDto,
  UndoLegacyInvoiceBatchResultDto,
} from '@storageos/shared';

/** Facturas del sistema anterior de un inquilino (solo consulta). */
export function useCustomerLegacyInvoices(customerId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['legacy-invoices', 'customer', customerId] as const,
    queryFn: () => apiFetch<CustomerLegacyInvoicesDto>(`/customers/${customerId}/legacy-invoices`),
    enabled: !!customerId && enabled,
  });
}

/** Importaciones del histórico de facturación. */
export function useLegacyInvoiceBatches(enabled = true) {
  return useQuery({
    queryKey: ['legacy-invoices', 'batches'] as const,
    queryFn: () => apiFetch<LegacyInvoiceBatchDto[]>('/legacy-invoices/batches'),
    enabled,
  });
}

/** Deshace una importación (borra sus facturas). */
export function useUndoLegacyInvoiceBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (batchId: string) =>
      apiFetch<UndoLegacyInvoiceBatchResultDto>(`/legacy-invoices/batches/${batchId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['legacy-invoices'] });
    },
  });
}

/** Crea el saldo pendiente de las facturas pendientes de un lote que aún no lo tengan. */
export function useCreateLegacyBatchBalances() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (batchId: string) =>
      apiFetch<LegacyInvoiceBalancesResultDto>(`/legacy-invoices/batches/${batchId}/balances`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['legacy-invoices'] });
      void qc.invalidateQueries({ queryKey: ['invoices'] });
    },
  });
}
