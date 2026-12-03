import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';
import { invalidateTenant } from './hooks';

import type {
  AdminInstallmentPaymentResultDto,
  PlatformRenewalNoticeDto,
  PlatformRenewalNoticeRunDto,
  PlatformRenewalNoticeSettingsDto,
  RecordInstallmentPaymentInput,
  UpdatePlatformRenewalNoticeInput,
} from '@storageos/shared';

/**
 * Mejoras de Cobros: pago por cuotas (Cobros pendientes y la ficha del tenant)
 * y aviso de renovación a quien paga a mano.
 */

/** «Registrar pago» marcando las cuotas que paga. */
export function useRecordInstallmentPayment(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      input: Partial<RecordInstallmentPaymentInput> & { amount: number; provider: string },
    ) =>
      adminApiFetch<AdminInstallmentPaymentResultDto>(
        `/admin/tenants/${tenantId}/saas-payments/installments`,
        { method: 'POST', json: input },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
      invalidateTenant(qc, tenantId);
    },
  });
}

const RENEWAL_KEY = ['admin', 'renewal-notices'] as const;

export function useRenewalNoticeSettings() {
  return useQuery({
    queryKey: [...RENEWAL_KEY, 'settings'] as const,
    queryFn: () =>
      adminApiFetch<PlatformRenewalNoticeSettingsDto>('/admin/renewal-notices/settings'),
  });
}

export function useUpdateRenewalNoticeSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformRenewalNoticeInput) =>
      adminApiFetch<PlatformRenewalNoticeSettingsDto>('/admin/renewal-notices/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: RENEWAL_KEY }),
  });
}

export function useRenewalNotices() {
  return useQuery({
    queryKey: [...RENEWAL_KEY, 'list'] as const,
    queryFn: () => adminApiFetch<PlatformRenewalNoticeDto[]>('/admin/renewal-notices'),
  });
}

export function useRunRenewalNotices() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<PlatformRenewalNoticeRunDto>('/admin/renewal-notices/run', { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: RENEWAL_KEY }),
  });
}
