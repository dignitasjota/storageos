'use client';

import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CreditCard, Loader2, Smartphone } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { useFiscalDataGate } from './fiscal-data-gate';

import type { RedsysPayMethod, TenantRedsysPaymentOptionsDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';
import { submitRedsysForm } from '@/lib/payments/redsys';
import {
  fetchSaasRedsysRedirect,
  useDisableSaasRedsysAutoCharge,
  useSaasRedsysOptions,
} from '@/lib/saas-billing/hooks';

const BRANDS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  diners: 'Diners',
  jcb: 'JCB',
};

/**
 * Pagar la suscripción con tarjeta o Bizum en el TPV de TrasterOS y, si el
 * banco lo permite, guardar la tarjeta para que se cobre sola cada mes.
 */
export function RedsysPaySection() {
  const options = useSaasRedsysOptions();
  const disable = useDisableSaasRedsysAutoCharge();
  const ask = useConfirm();
  const gate = useFiscalDataGate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<RedsysPayMethod | null>(null);
  const [saveCard, setSaveCard] = useState(true);
  // Si debe varios meses, por defecto los paga todos de una vez.
  const [months, setMonths] = useState<number | null>(null);

  // Vuelta del TPV: Redsys avisa al servidor por su cuenta; puede tardar unos segundos.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('redsys');
    if (!result) return;
    if (result === 'ok') {
      toast.success('Pago recibido. Puede tardar unos segundos en aparecer.');
      const refresh = () => void qc.invalidateQueries({ queryKey: ['saas-billing'] });
      const timers = [2000, 6000, 15000].map((ms) => window.setTimeout(refresh, ms));
      window.history.replaceState(null, '', window.location.pathname);
      return () => timers.forEach((t) => window.clearTimeout(t));
    }
    toast.error('El pago no se ha completado. No se te ha cobrado nada.');
    window.history.replaceState(null, '', window.location.pathname);
    return undefined;
  }, [qc]);

  const o = options.data;
  if (!o) return null;
  if (!o.available) {
    // De baja: no se puede pagar desde aquí.
    if (o.reason === 'cancelled') {
      return (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Pagar con tarjeta o Bizum</CardTitle>
            <CardDescription>
              Tu cuenta está dada de baja. Si quieres volver, contacta con nosotros desde Soporte.
            </CardDescription>
          </CardHeader>
        </Card>
      );
    }
    // Con el TPV apagado, la tarjeta guardada se sigue viendo y se puede quitar.
    if (o.savedCard && o.autoChargePaused) return <PausedCard />;
    return null;
  }

  async function payNow(method: RedsysPayMethod) {
    setBusy(method);
    try {
      const keepCard = method === 'card' && o!.cardOnFileAvailable && saveCard;
      const redirect = await fetchSaasRedsysRedirect(method, keepCard, payMonths);
      if (redirect.paidWithoutCharge) {
        // Cupón del 100 %: no hay nada que cobrar; el periodo ya está pagado.
        setBusy(null);
        toast.success('Cuota pagada con tu cupón: no se te ha cobrado nada.');
        void qc.invalidateQueries({ queryKey: ['saas-billing'] });
        return;
      }
      submitRedsysForm(redirect);
    } catch (err) {
      setBusy(null);
      // Sin datos de facturación: se le piden y se sigue con el pago.
      if (gate.handleError(err, () => payNow(method))) return;
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo abrir el pago');
    }
  }
  const pay = (method: RedsysPayMethod) => gate.run(() => payNow(method));

  const maxMonths = Math.min(12, Math.max(1, o.maxMonths));
  const owed = Math.min(maxMonths, Math.max(1, o.monthsOwed));
  const payMonths = Math.min(maxMonths, months ?? owed);
  // Lo que puede elegir: con un plan por trastero, solo los meses que debe.
  const monthChoices = Math.min(maxMonths, Math.max(owed, 3));
  // Lo que cobra el TPV por cada opción (con un cupón de cuotas limitadas no es
  // la cuota por N); guardando la tarjeta, la cuota lleva también los extras.
  const withCard = o.cardOnFileAvailable && saveCard && !o.autoCharge;
  const table = withCard ? o.monthOptionsWithCard : o.monthOptions;
  const priceFor = (n: number) => table.find((x) => x.months === n)?.amount ?? o.amount * n;
  const owedTotal = o.monthOptions.find((x) => x.months === o.monthsOwed)?.amount;
  const pending = o.pendingCharge;
  const card = o.savedCard;
  const cardName = card
    ? `${card.brand ? (BRANDS[card.brand] ?? card.brand) : 'Tarjeta'}${card.last4 ? ` ···· ${card.last4}` : ''}`
    : '';
  const cardExpiry =
    card?.expMonth && card.expYear
      ? `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}`
      : null;

  return (
    <Card className={o.pastDue ? 'border-destructive/50' : undefined}>
      {gate.dialog}
      <CardHeader>
        <CardTitle className="text-base">
          {o.autoCharge ? 'Cobro automático con tarjeta' : 'Pagar con tarjeta o Bizum'}
        </CardTitle>
        <CardDescription>
          {o.sepaArrears
            ? 'La domiciliación no ha podido cobrar tu cuota. Paga ahora lo pendiente con tarjeta o Bizum; las próximas cuotas se siguen cobrando por domiciliación.'
            : o.pastDue
              ? 'Tienes un pago pendiente. Págalo ahora y tu cuenta vuelve a estar al día.'
              : o.autoCharge
                ? 'Tu suscripción se cobra sola cada mes con tu tarjeta guardada.'
                : 'Paga el siguiente mes de tu suscripción cuando quieras.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {o.autoCharge && card ? <CardExpiryBanner card={card} /> : null}
        {(o.autoCharge || o.autoChargePaused) && card ? (
          <div className="rounded-md border p-3">
            <p className="font-medium">
              {cardName}
              {cardExpiry ? (
                <span className="font-normal text-muted-foreground"> · caduca {cardExpiry}</span>
              ) : null}
            </p>
            <p className="text-muted-foreground">
              {o.autoChargePaused
                ? 'El cobro automático está parado por ahora: paga tu cuota aquí con tarjeta o Bizum.'
                : pending?.state === 'charging'
                  ? `Estamos cobrando ${formatEur(o.amount)}: esperando la respuesta del banco.`
                  : pending?.state === 'unanswered'
                    ? `El banco no ha respondido al cobro de ${formatEur(o.amount)}: lo estamos comprobando y no se te cobrará dos veces.`
                    : pending?.state === 'retrying' && pending.nextAttemptAt
                      ? `Cobro pendiente: ${formatEur(o.amount)}. Lo volvemos a intentar el ${formatDate(pending.nextAttemptAt)}.`
                      : `Próximo cobro: ${formatEur(o.amount)}${o.currentPeriodEnd ? ` el ${formatDate(o.currentPeriodEnd)}` : ''}.`}
            </p>
            {card.lastError ? (
              <p className="mt-1 text-destructive">
                El último cobro no se pudo hacer: {card.lastError}. Paga ahora con otra tarjeta.
              </p>
            ) : null}
          </div>
        ) : (
          <p>
            <span className="font-medium">{formatEur(priceFor(1))}</span> (IVA incluido) · un mes
            del plan {o.planName}
            {withCard && priceFor(1) !== o.amount ? ' con sus extras' : ''}
            {o.currentPeriodEnd ? ` desde el ${formatDate(o.currentPeriodEnd)}` : ''}.
          </p>
        )}

        {monthChoices > 1 ? (
          <div className="space-y-1">
            {o.monthsOwed > 1 ? (
              <p className="text-destructive">
                Debes {o.monthsOwed} meses
                {owedTotal !== undefined ? ` (${formatEur(owedTotal)})` : ''}.
                {o.monthsOwed > maxMonths
                  ? ` De una vez se pueden pagar como mucho ${maxMonths}; el resto, en otro pago.`
                  : ''}
              </p>
            ) : null}
            <label className="flex flex-wrap items-center gap-2">
              Pagar
              <select
                className="h-9 rounded-md border bg-background px-2 text-base sm:text-sm"
                value={payMonths}
                onChange={(e) => setMonths(Number(e.target.value))}
              >
                {Array.from({ length: monthChoices }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n === 1 ? '1 mes' : `${n} meses`} · {formatEur(priceFor(n))}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        {o.cardOnFileAvailable ? (
          <label className="flex items-start gap-2">
            <Checkbox
              checked={saveCard}
              onCheckedChange={(v) => setSaveCard(v === true)}
              className="mt-0.5"
            />
            <span>
              {o.autoCharge
                ? 'Guardar la tarjeta con la que pague ahora para los próximos cobros'
                : 'Guardar la tarjeta y cobrar automáticamente cada mes'}
              <span className="block text-xs text-muted-foreground">
                Solo con tarjeta. Puedes desactivarlo cuando quieras.
                {!o.autoCharge && o.monthOptionsWithCard[0]?.amount !== o.monthOptions[0]?.amount
                  ? ' Desde este pago la cuota lleva también tus extras (se cobran juntos).'
                  : ''}
              </span>
            </span>
          </label>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {o.cardEnabled ? (
            <Button
              variant={o.autoCharge && !o.pastDue ? 'outline' : 'default'}
              onClick={() => void pay('card')}
              disabled={busy !== null}
            >
              {busy === 'card' ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <CreditCard className="mr-2 h-4 w-4" />
              )}
              {o.autoCharge ? 'Pagar ahora con otra tarjeta' : 'Pagar con tarjeta'}
            </Button>
          ) : null}
          {o.bizumEnabled ? (
            <Button variant="outline" onClick={() => void pay('bizum')} disabled={busy !== null}>
              {busy === 'bizum' ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Smartphone className="mr-2 h-4 w-4" />
              )}
              Pagar con Bizum
            </Button>
          ) : null}
          {o.autoCharge || (o.autoChargePaused && card) ? (
            <Button
              variant="ghost"
              disabled={disable.isPending}
              onClick={async () => {
                const ok = await ask({
                  title: 'Desactivar el cobro automático',
                  description:
                    'Se borra la tarjeta guardada y tendrás que pagar cada mes desde aquí o por transferencia.',
                  confirmLabel: 'Desactivar',
                  destructive: true,
                });
                if (!ok) return;
                try {
                  await disable.mutateAsync();
                  toast.success('Cobro automático desactivado.');
                } catch (err) {
                  toast.error(err instanceof ApiError ? err.body.message : 'No se pudo desactivar');
                }
              }}
            >
              Desactivar el cobro automático
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground">
          Se abre la pasarela segura del banco. La factura te llega por correo y queda en «Facturas
          y pagos».
        </p>
      </CardContent>
    </Card>
  );
}

/**
 * La tarjeta guardada caduca en los próximos 30 días o ya caducó: los cobros
 * automáticos fallarán. Se cambia pagando con la nueva y guardándola.
 */
function CardExpiryBanner({
  card,
}: {
  card: NonNullable<TenantRedsysPaymentOptionsDto['savedCard']>;
}) {
  if (card.expiry !== 'soon' && card.expiry !== 'expired') return null;
  const expired = card.expiry === 'expired';
  const date = card.expiresOn ? formatDate(card.expiresOn) : null;
  return (
    <p
      role="alert"
      className={`flex gap-2 rounded-md border p-3 ${
        expired
          ? 'border-red-300 bg-red-50 text-red-900 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200'
          : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200'
      }`}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        {expired
          ? `Tu tarjeta guardada caducó${date ? ` el ${date}` : ''}: los próximos cobros no saldrán. Paga la próxima cuota con la tarjeta nueva marcando «Guardar la tarjeta…» y los cobros irán con ella.`
          : `Tu tarjeta guardada caduca${date ? ` el ${date}` : ' pronto'}. Si tu banco te ha dado una nueva, guárdala antes: paga la próxima cuota con ella marcando «Guardar la tarjeta…».`}
      </span>
    </p>
  );
}

/**
 * Tarjeta guardada con el cobro automático parado (TPV o pago por referencia
 * apagados): se ve y se puede quitar.
 */
function PausedCard() {
  const options = useSaasRedsysOptions();
  const disable = useDisableSaasRedsysAutoCharge();
  const ask = useConfirm();
  const card = options.data?.savedCard;
  if (!card) return null;
  const name = `${card.brand ? (BRANDS[card.brand] ?? card.brand) : 'Tarjeta'}${card.last4 ? ` ···· ${card.last4}` : ''}`;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Cobro automático con tarjeta</CardTitle>
        <CardDescription>
          El cobro automático con tu tarjeta guardada está parado por ahora. Mientras tanto, paga tu
          cuota por transferencia o escríbenos desde Soporte.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="font-medium">{name}</p>
        <Button
          variant="ghost"
          disabled={disable.isPending}
          onClick={async () => {
            const ok = await ask({
              title: 'Quitar la tarjeta guardada',
              description: 'Se borra la tarjeta guardada y pasas a pagar tu cuota a mano.',
              confirmLabel: 'Quitar',
              destructive: true,
            });
            if (!ok) return;
            try {
              await disable.mutateAsync();
              toast.success('Tarjeta quitada.');
            } catch (err) {
              toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar');
            }
          }}
        >
          Quitar la tarjeta guardada
        </Button>
      </CardContent>
    </Card>
  );
}
