import { saasCancelEligibility, type TenantSubscriptionDto } from '@storageos/shared';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import { useRequestSaasCancel, useWithdrawSaasCancel } from '@/lib/saas-billing/hooks';

/**
 * Baja de la suscripción para el tenant que paga el plan a mano. No es
 * inmediata: sigue activo hasta el fin del periodo pagado. Solo se muestra si
 * puede pedirla o ya tiene una petición pendiente.
 */
export function CancelRequestSection({ sub }: { sub: TenantSubscriptionDto }) {
  const request = useRequestSaasCancel();
  const withdraw = useWithdrawSaasCancel();
  const confirm = useConfirm();
  const pending = sub.cancelRequest ?? null;

  const canRequest = saasCancelEligibility({
    billingExempt: sub.billingExempt,
    billingMode: sub.billingMode,
    stripeSubscriptionId: sub.stripeSubscriptionId,
    planPriceMonthly: sub.plan.priceMonthly,
    status: sub.status,
    alreadyRequested: false,
  }).ok;
  if (!pending && !canRequest) return null;

  const until = formatDate(sub.currentPeriodEnd);

  async function onRequest() {
    const res = await confirm({
      title: 'Darme de baja',
      description: (
        <span className="block space-y-2">
          <span className="block">
            Tu suscripción seguirá activa hasta el {until}, el final del periodo que ya has pagado.
          </span>
          <span className="block">
            Si pagas antes de esa fecha, la petición se anula sola. También puedes retirarla cuando
            quieras.
          </span>
          <span className="block">
            Nos pondremos en contacto contigo para confirmarlo y cerrar la cuenta.
          </span>
        </span>
      ),
      confirmLabel: 'Pedir la baja',
      destructive: true,
      input: { label: 'Motivo (opcional)', placeholder: 'Por qué te vas' },
    });
    if (!res) return;
    try {
      await request.mutateAsync({ ...(res.value ? { reason: res.value } : {}) });
      toast.success('Hemos recibido tu petición. Seguirás activo hasta el final del periodo.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo pedir la baja.');
    }
  }

  async function onWithdraw() {
    try {
      await withdraw.mutateAsync();
      toast.success('Petición retirada. Tu suscripción sigue como antes.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo retirar la petición.');
    }
  }

  if (pending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Baja solicitada</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="rounded-md border border-yellow-300 bg-yellow-50 px-3 py-2 text-xs text-yellow-900 dark:border-yellow-900/50 dark:bg-yellow-900/10 dark:text-yellow-200">
            Pediste la baja el {formatDate(pending.requestedAt)}. Seguirás activo hasta el{' '}
            {formatDate(pending.effectiveAt)}, si no pagas antes.
          </p>
          <Button variant="outline" onClick={onWithdraw} disabled={withdraw.isPending}>
            {withdraw.isPending ? 'Retirando...' : 'Retirar la petición'}
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Darme de baja</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Pagas el plan a mano, así que la baja no es automática: se hace efectiva al terminar el
          periodo que ya has pagado ({until}).
        </p>
        <Button variant="outline" onClick={onRequest} disabled={request.isPending}>
          {request.isPending ? 'Enviando...' : 'Darme de baja'}
        </Button>
      </CardContent>
    </Card>
  );
}
