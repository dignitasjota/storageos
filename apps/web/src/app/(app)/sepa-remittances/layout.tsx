'use client';

import type { ReactNode } from 'react';

import { FeatureGate } from '@/components/auth/feature-gate';
import { useHasFeature } from '@/lib/auth/hooks';
import { useSepaRemittances } from '@/lib/sepa/hooks';

/**
 * Sin la función en el plan se ofrece contratarla, salvo que haya remesas
 * hechas: esas hay que poder descargarlas, registrarlas o cancelarlas.
 */
export default function FeatureLayout({ children }: { children: ReactNode }) {
  const has = useHasFeature('sepa');
  const remittances = useSepaRemittances(!has);
  if (has) return <>{children}</>;
  if (!remittances.data?.length) return <FeatureGate feature="sepa">{children}</FeatureGate>;
  return (
    <>
      <p className="mx-4 mt-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm sm:mx-6">
        Tu plan ya no incluye la domiciliación SEPA. Puedes cerrar las remesas que tienes, pero no
        crear nuevas.
      </p>
      {children}
    </>
  );
}
