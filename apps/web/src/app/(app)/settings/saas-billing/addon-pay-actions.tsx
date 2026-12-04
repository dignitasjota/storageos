'use client';

import { useQueryClient } from '@tanstack/react-query';
import { CreditCard, Loader2, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { useFiscalDataGate } from './fiscal-data-gate';

import type { AddonPaymentOptionsDto, RedsysPayMethod } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';
import { submitRedsysForm } from '@/lib/payments/redsys';
import { fetchAddonRedsysRedirect } from '@/lib/saas-billing/hooks';

/**
 * Vuelta del TPV tras pagar un extra (`?addonpay=ok|ko`): el banco avisa al
 * servidor por su cuenta y puede tardar unos segundos.
 */
export function useAddonPayReturn(): void {
  const qc = useQueryClient();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('addonpay');
    if (!result) return;
    window.history.replaceState(null, '', window.location.pathname);
    if (result !== 'ok') {
      toast.error('El pago no se ha completado. No se te ha cobrado nada.');
      return;
    }
    toast.success('Pago del extra recibido. Puede tardar unos segundos en aparecer.');
    const refresh = () => void qc.invalidateQueries({ queryKey: ['saas-billing'] });
    const timers = [2000, 6000, 15000].map((ms) => window.setTimeout(refresh, ms));
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [qc]);
}

/**
 * Lo que debe de un extra que se cobra aparte y cómo pagarlo: con tarjeta o
 * Bizum en el TPV de TrasterOS, o por transferencia.
 */
export function AddonPayActions({
  assignmentId,
  amount,
  payment,
}: {
  assignmentId: string;
  amount: number;
  payment: AddonPaymentOptionsDto | undefined;
}) {
  const gate = useFiscalDataGate();
  const [busy, setBusy] = useState<RedsysPayMethod | null>(null);

  async function payNow(method: RedsysPayMethod) {
    setBusy(method);
    try {
      submitRedsysForm(await fetchAddonRedsysRedirect(assignmentId, method));
    } catch (err) {
      setBusy(null);
      if (gate.handleError(err, () => payNow(method))) return;
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo abrir el pago.');
    }
  }
  const pay = (method: RedsysPayMethod) => void gate.run(() => payNow(method));

  if (!payment) return null;
  return (
    <div className="mt-1 w-full space-y-1.5">
      {payment.cardEnabled && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => pay('card')} disabled={busy !== null}>
            {busy === 'card' ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <CreditCard className="size-4" />
            )}
            Pagar {formatEur(amount)} con tarjeta
          </Button>
          {payment.bizumEnabled && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => pay('bizum')}
              disabled={busy !== null}
            >
              {busy === 'bizum' ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Smartphone className="size-4" />
              )}
              Bizum
            </Button>
          )}
        </div>
      )}
      {payment.transferIban && (
        <p className="text-xs text-muted-foreground">
          {payment.cardEnabled ? 'O por transferencia' : 'Por transferencia'}: IBAN{' '}
          <span className="font-mono">{payment.transferIban}</span>, concepto «
          {payment.transferConcept}».
        </p>
      )}
      {!payment.cardEnabled && !payment.transferIban && (
        <p className="text-xs text-muted-foreground">
          {payment.contactEmail
            ? `Escríbenos a ${payment.contactEmail} y te diremos cómo pagarlo.`
            : 'Escríbenos desde Soporte y te diremos cómo pagarlo.'}
        </p>
      )}
      {gate.dialog}
    </div>
  );
}
