'use client';

import { Button } from '@/components/ui/button';
import { rememberOwnTab } from '@/lib/auth/impersonation';

/** Usar esta pestaña con la cuenta propia: hay que pedirlo. */
export function OwnAccountButton() {
  return (
    <Button
      variant="outline"
      className="mt-6"
      onClick={() => {
        rememberOwnTab();
        window.location.assign('/dashboard');
      }}
    >
      Entrar en mi cuenta
    </Button>
  );
}
