'use client';

import { useInfiniteQuery, useQuery } from '@tanstack/react-query';

import type {
  SecurityBlockHistoryDto,
  SecurityEventDetailDto,
  SecurityEventGroupBy,
  SecurityEventGroupDetailDto,
  SecurityEventGroupsDto,
} from '@storageos/shared';

import { adminApiFetch } from '@/lib/admin/api';

export type SecurityEventFilters = Record<string, string>;

export function useSecurityEventGroups(by: SecurityEventGroupBy, filters: SecurityEventFilters) {
  return useInfiniteQuery({
    queryKey: ['admin', 'security-events', 'groups', by, filters],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ ...filters, by, page: String(pageParam) });
      return adminApiFetch<SecurityEventGroupsDto>(`/admin/security-events/groups?${params}`);
    },
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextPage ?? undefined,
  });
}

export function useSecurityEventGroupDetail(
  by: SecurityEventGroupBy,
  key: string,
  filters: SecurityEventFilters,
) {
  return useQuery({
    queryKey: ['admin', 'security-events', 'group', by, key, filters],
    queryFn: () => {
      const params = new URLSearchParams({ ...filters, by, key });
      return adminApiFetch<SecurityEventGroupDetailDto>(
        `/admin/security-events/groups/detail?${params}`,
      );
    },
  });
}

export function useSecurityEventDetail(id: string) {
  return useQuery({
    queryKey: ['admin', 'security-events', 'detail', id],
    queryFn: () => adminApiFetch<SecurityEventDetailDto>(`/admin/security-events/${id}`),
  });
}

export function useSecurityBlockHistory(enabled: boolean) {
  return useQuery({
    // Bajo la clave de los bloqueos: bloquear o desbloquear la refresca.
    queryKey: ['admin', 'security-blocks', 'history'],
    queryFn: () => adminApiFetch<SecurityBlockHistoryDto[]>('/admin/security-blocks/history'),
    enabled,
  });
}
