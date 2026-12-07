import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  EmailHealthThresholds,
  PlatformEmailAddressDto,
  PlatformEmailHealthDto,
  UnblockEmailAddressResultDto,
  UpdateEmailHealthSettingsInput,
} from '@storageos/shared';

/** Salud de la entrega de los correos (30 días). */
export function useEmailHealth() {
  return useQuery({
    queryKey: ['admin', 'email-log', 'health'],
    queryFn: () => adminApiFetch<PlatformEmailHealthDto>('/admin/email-log/health'),
  });
}

export function useUpdateEmailHealthSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateEmailHealthSettingsInput) =>
      adminApiFetch<EmailHealthThresholds>('/admin/email-log/health/settings', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'email-log', 'health'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'today'] });
    },
  });
}

/** Ficha de una dirección: bloqueos, baja de novedades, usuarios y recuentos. */
export function useEmailAddress(email: string | null) {
  return useQuery({
    queryKey: ['admin', 'email-log', 'address', email],
    queryFn: () =>
      adminApiFetch<PlatformEmailAddressDto>(
        `/admin/email-log/address?email=${encodeURIComponent(email ?? '')}`,
      ),
    enabled: !!email,
  });
}

/** Quita el bloqueo total de una dirección (también en Brevo). */
export function useUnblockEmailAddress() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (email: string) =>
      adminApiFetch<UnblockEmailAddressResultDto>('/admin/email-log/address/unblock', {
        method: 'POST',
        json: { email },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'email-log'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'email-settings', 'suppressions'] });
    },
  });
}
