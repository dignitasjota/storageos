'use client';

import { useCallback, useState, type ReactNode } from 'react';

import { BillingDetailsSection } from './billing-details-section';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ApiError } from '@/lib/auth/api';
import { useSaasBillingDetails } from '@/lib/saas-billing/hooks';

type Action = () => Promise<void> | void;

/**
 * Antes del primer pago (Stripe, tarjeta o Bizum, orden de domiciliación) el
 * tenant tiene que tener razón social, NIF válido y domicilio. Si le faltan,
 * se le piden en un diálogo y, al guardarlos, se sigue con el pago.
 *
 *   const gate = useFiscalDataGate();
 *   <Button onClick={() => gate.run(() => pagar())} />
 *   {gate.dialog}
 */
export function useFiscalDataGate(): {
  run: (action: Action) => Promise<void>;
  /** Para el `catch` de una acción: true si el servidor pidió los datos (y abre el diálogo). */
  handleError: (err: unknown, retry: Action) => boolean;
  dialog: ReactNode;
} {
  const details = useSaasBillingDetails();
  const [pending, setPending] = useState<Action | null>(null);

  const run = useCallback(
    async (action: Action) => {
      if ((details.data?.missing.length ?? 0) > 0) {
        setPending(() => action);
        return;
      }
      await action();
    },
    [details.data],
  );

  const handleError = useCallback((err: unknown, retry: Action) => {
    if (err instanceof ApiError && err.body.code === 'billing_details_required') {
      setPending(() => retry);
      return true;
    }
    return false;
  }, []);

  const dialog = (
    <Dialog open={pending !== null} onOpenChange={(o) => !o && setPending(null)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Antes de pagar, tus datos de facturación</DialogTitle>
        </DialogHeader>
        <BillingDetailsSection
          variant="gate"
          onSaved={(missing) => {
            if (missing.length > 0) return;
            const action = pending;
            setPending(null);
            void action?.();
          }}
        />
      </DialogContent>
    </Dialog>
  );

  return { run, handleError, dialog };
}
