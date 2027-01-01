import type { ReactNode } from 'react';

import { LostFeatureGate } from '@/components/auth/lost-feature-gate';

/** Sin la función en el plan solo se entra si queda algo que cerrar. */
export default function FeatureLayout({ children }: { children: ReactNode }) {
  return (
    <LostFeatureGate feature="rent_increases" listPath="/rent-increases">
      {children}
    </LostFeatureGate>
  );
}
