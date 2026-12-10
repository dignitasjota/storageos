'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  LegalAcceptancesDto,
  LegalCoherenceIssueDto,
  LegalReminderResultDto,
  LegalSlug,
} from '@storageos/shared';

import { adminApiFetch } from '@/lib/admin/api';

export function useLegalAcceptances(slug: LegalSlug, versionId: string) {
  return useQuery({
    queryKey: ['admin', 'legal', slug, 'acceptances', versionId] as const,
    queryFn: () =>
      adminApiFetch<LegalAcceptancesDto>(
        `/admin/platform/legal/${slug}/versions/${versionId}/acceptances`,
      ),
  });
}

export function useRemindLegal(slug: LegalSlug, versionId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tenantIds?: string[]) =>
      adminApiFetch<LegalReminderResultDto>(
        `/admin/platform/legal/${slug}/versions/${versionId}/remind`,
        { method: 'POST', json: tenantIds ? { tenantIds } : {} },
      ),
    onSettled: () =>
      void qc.invalidateQueries({ queryKey: ['admin', 'legal', slug, 'acceptances', versionId] }),
  });
}

/** La clave cuelga de `legal` para que se recalcule al guardar un texto. */
export function useLegalCoherence() {
  return useQuery({
    queryKey: ['admin', 'legal', 'coherence'] as const,
    queryFn: () => adminApiFetch<LegalCoherenceIssueDto[]>('/admin/platform/legal-coherence'),
  });
}
