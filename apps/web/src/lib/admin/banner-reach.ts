import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { adminApiFetch } from './api';

import type { PlatformBannerReachDto, PlatformBannerReachInput } from '@storageos/shared';

/**
 * «Lo verán N tenants»: a cuántos tenants (y usuarios) llega el público que se
 * está eligiendo, antes de guardar. Espera medio segundo a que se deje de
 * pulsar para no pedirlo en cada clic.
 */
export function useBannerReach(input: PlatformBannerReachInput) {
  const key = JSON.stringify({
    plans: [...input.plans].sort(),
    statuses: [...input.statuses].sort(),
  });
  const [debounced, setDebounced] = useState(key);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(key), 400);
    return () => window.clearTimeout(t);
  }, [key]);
  return useQuery({
    queryKey: ['admin', 'platform', 'banners', 'reach', debounced] as const,
    queryFn: () =>
      adminApiFetch<PlatformBannerReachDto>('/admin/platform/banners/reach', {
        method: 'POST',
        json: JSON.parse(debounced) as PlatformBannerReachInput,
      }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}
