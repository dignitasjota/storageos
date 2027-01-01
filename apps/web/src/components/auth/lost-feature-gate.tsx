'use client';

import { useQuery } from '@tanstack/react-query';

import type { TenantFeature } from '@storageos/shared';
import type { ReactNode } from 'react';

import { FeatureGate } from '@/components/auth/feature-gate';
import { apiFetch } from '@/lib/auth/api';
import { useHasFeature, useMe } from '@/lib/auth/hooks';

/**
 * Como `FeatureGate`, pero si el plan ya no incluye la función y hay algo
 * creado (`listPath`), deja entrar: hay que poder consultarlo y deshacerlo.
 */
export function LostFeatureGate({
  feature,
  listPath,
  children,
}: {
  feature: TenantFeature;
  listPath: string;
  children: ReactNode;
}) {
  const me = useMe();
  const has = useHasFeature(feature);
  const created = useQuery({
    queryKey: ['lost-feature', listPath],
    queryFn: () => apiFetch<unknown[] | { items: unknown[] }>(listPath),
    enabled: !!me.data && !has,
    retry: false,
  });
  if (!me.data) return null;
  if (has) return <>{children}</>;
  if (created.isLoading) return null;
  const list = Array.isArray(created.data) ? created.data : created.data?.items;
  if (!list?.length) return <FeatureGate feature={feature}>{children}</FeatureGate>;
  return (
    <>
      <p className="mx-4 mt-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm sm:mx-6">
        Tu plan ya no incluye esta función. Puedes consultar y cerrar lo que tienes, pero no crear
        nada nuevo.
      </p>
      {children}
    </>
  );
}
