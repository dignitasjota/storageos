'use client';

import { quoteCouponDurationText, type TenantQuoteOfferDto } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';
import { useAcceptSaasQuoteOffer, useSaasQuoteOffers } from '@/lib/saas-billing/hooks';

/** Cómo se le cobrará después de aceptar, según cómo paga hoy. */
function payingAfter(billingMode: string, hasStripe: boolean): string {
  if (hasStripe) return 'Stripe ajusta la diferencia en tu próxima factura.';
  if (billingMode === 'sepa') return 'Se cobrará por domiciliación en tu próxima cuota.';
  if (billingMode === 'redsys') return 'Se cobrará con tu tarjeta guardada en tu próxima cuota.';
  return 'Pagas como siempre: con tarjeta o Bizum más abajo, o por transferencia.';
}

/**
 * Propuestas que TrasterOS le ha enviado al tenant (también las que recibió
 * siendo lead). «Aceptar la propuesta» le deja asignados el plan, el ciclo, los
 * extras y el descuento, pague como pague. `highlightId` resalta la del enlace.
 */
export function QuoteOffersSection({
  highlightId,
  billingMode,
  hasStripe,
}: {
  highlightId: string | null;
  billingMode: string;
  hasStripe: boolean;
}) {
  const offers = useSaasQuoteOffers();
  const accept = useAcceptSaasQuoteOffer();
  const confirm = useConfirm();
  const list = offers.data ?? [];
  if (offers.isError) {
    return (
      <p className="text-sm text-muted-foreground">
        No se pudieron cargar tus propuestas.{' '}
        <button type="button" className="underline" onClick={() => void offers.refetch()}>
          Reintentar
        </button>
      </p>
    );
  }
  if (list.length === 0) {
    return highlightId && !offers.isLoading ? (
      <p className="rounded-md border px-3 py-2 text-sm text-muted-foreground">
        Esa propuesta ya no está disponible (caducó, se aceptó o se sustituyó por otra). Si te
        interesa, escríbenos desde Soporte.
      </p>
    ) : null;
  }

  async function onAccept(o: TenantQuoteOfferDto) {
    const period = o.cycle === 'yearly' ? 'al año' : 'al mes';
    const ok = await confirm({
      title: `Aceptar la propuesta: plan ${o.planName}`,
      description: (
        <span className="block space-y-2">
          <span className="block">
            Pasarás a pagar {formatEur(o.total)} {period}
            {o.couponCode
              ? ` con el cupón ${o.couponCode} (${quoteCouponDurationText(o.couponMonths)})`
              : ''}
            .
            {o.totalAfterCoupon != null
              ? ` Después, ${formatEur(o.totalAfterCoupon)} ${period}.`
              : ''}
          </span>
          <span className="block">
            Se aplican ya el plan, los extras y el descuento. {payingAfter(billingMode, hasStripe)}
          </span>
        </span>
      ),
      confirmLabel: 'Aceptar la propuesta',
    });
    if (!ok) return;
    try {
      await accept.mutateAsync(o.id);
      toast.success('Propuesta aceptada: tu suscripción ya está al día con lo propuesto.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo aceptar la propuesta.');
    }
  }

  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-base font-medium">Tu propuesta</h2>
        <p className="text-sm text-muted-foreground">
          Lo que te hemos propuesto. Al aceptarla se aplica a tu suscripción, pagues como pagues.
        </p>
      </div>
      {list.map((o) => {
        const period = o.cycle === 'yearly' ? 'al año' : 'al mes';
        return (
          <Card
            key={o.id}
            className={o.id === highlightId ? 'border-primary ring-2 ring-primary/30' : undefined}
          >
            <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
              <CardTitle className="text-base">
                Plan {o.planName} · {o.cycle === 'yearly' ? 'pago anual' : 'pago mensual'}
              </CardTitle>
              {o.expiresAt && (
                <Badge variant="outline">Vale hasta el {formatDate(o.expiresAt)}</Badge>
              )}
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <ul className="space-y-1">
                {o.lines.map((l) => (
                  <li key={l.label} className="flex justify-between gap-2">
                    <span>{l.label}</span>
                    <span className="tabular-nums">{formatEur(l.amount)}</span>
                  </li>
                ))}
                {o.discount > 0 && (
                  <li className="flex justify-between gap-2 text-emerald-700 dark:text-emerald-400">
                    <span>
                      Cupón {o.couponCode} · {quoteCouponDurationText(o.couponMonths)}
                    </span>
                    <span className="tabular-nums">−{formatEur(o.discount)}</span>
                  </li>
                )}
              </ul>
              <div className="flex items-baseline justify-between border-t pt-2">
                <span className="font-medium">Total {period}</span>
                <span className="text-lg font-semibold tabular-nums">{formatEur(o.total)}</span>
              </div>
              {o.totalAfterCoupon != null && (
                <p className="text-xs text-muted-foreground">
                  Cuando se acabe el descuento: {formatEur(o.totalAfterCoupon)} {period}.
                </p>
              )}
              {o.unavailable ? (
                <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                  Esta propuesta ya no se puede aceptar: {o.unavailable.charAt(0).toLowerCase()}
                  {o.unavailable.slice(1)}. Escríbenos desde Soporte y te preparamos otra.
                </p>
              ) : o.cycle === 'yearly' &&
                !hasStripe &&
                (billingMode === 'sepa' || billingMode === 'redsys') ? (
                <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                  Tu cuota se cobra cada mes{' '}
                  {billingMode === 'sepa' ? 'por domiciliación' : 'con tu tarjeta guardada'}, que no
                  admite pagos anuales. Para pagar el año entero, hazlo con tarjeta en el momento o
                  por transferencia: escríbenos desde Soporte y te dejamos la propuesta lista.
                </p>
              ) : (
                <Button
                  className="w-full sm:w-auto"
                  disabled={accept.isPending}
                  onClick={() => void onAccept(o)}
                >
                  {accept.isPending && accept.variables === o.id ? (
                    <Loader2 className="mr-1.5 size-4 animate-spin" />
                  ) : null}
                  Aceptar la propuesta
                </Button>
              )}
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}
