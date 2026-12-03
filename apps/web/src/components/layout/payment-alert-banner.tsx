'use client';

import { AlertTriangle, Check } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/auth/api';
import { useBillingStatus } from '@/lib/auth/hooks';
import { formatDate } from '@/lib/format';
import { useCreateSupportTicket } from '@/lib/support/hooks';

/**
 * Banner de «pago pendiente» en el panel del tenant. Visible para cualquier
 * usuario del tenant cuando la suscripción está impagada (`past_due`) o hay
 * add-ons suspendidos por impago.
 *
 * - Plan (Stripe): se regulariza online → enlace a la suscripción (portal Stripe).
 * - Add-ons (pago manual/offline): no hay pago online → botón que abre un ticket
 *   de soporte al super admin para avisar del pago; él lo confirma y reactiva.
 * - Cuenta suspendida: el panel queda en solo lectura (el API responde 403
 *   `tenant_suspended_read_only` a cualquier cambio salvo pagar y soporte) y los
 *   inquilinos no entran al área de clientes hasta que se registre el pago.
 */
export function PaymentAlertBanner() {
  const status = useBillingStatus();
  const createTicket = useCreateSupportTicket();
  const [notified, setNotified] = useState(false);

  const data = status.data;
  if (!data?.hasIssue) return null;

  // Cuenta dada de baja: solo lectura, sin pagos; para volver, por soporte.
  if (data.cancelled) {
    return (
      <div className="border-b border-slate-300 bg-slate-100 text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
        <div className="container flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs font-medium">
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            Tu cuenta está dada de baja: el panel está en solo lectura. Puedes consultar y descargar
            tus datos.
          </span>
          <Link
            href="/settings/data-export"
            className="underline underline-offset-2 hover:opacity-80"
          >
            Descargar mis datos
          </Link>
          <Link href="/support" className="underline underline-offset-2 hover:opacity-80">
            Escribir a soporte
          </Link>
        </div>
      </div>
    );
  }

  // Solo lectura que ya ha firmado la domiciliación: ya ha elegido cómo pagar;
  // el panel vuelve a la normalidad cuando se cobre el adeudo.
  if (data.expired && data.sepaAwaitingFirstDebit && !data.pastDue) {
    const when = data.sepaAwaitingFirstDebit.nextDebitDate;
    return (
      <div className="border-b border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-900/50 dark:bg-sky-950/40 dark:text-sky-200">
        <div className="container flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs font-medium">
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            Has firmado la domiciliación de tu cuota.{' '}
            {when
              ? `Se cargará en tu cuenta el ${formatDate(when)}; `
              : 'Se cargará en la próxima remesa (te avisaremos antes por correo); '}
            hasta entonces el panel sigue en solo lectura.
          </span>
        </div>
      </div>
    );
  }

  // Prueba (o plan gratuito) terminada sin pagar: solo lectura hasta que pague.
  if (data.expired && !data.pastDue && data.suspendedAddons.length === 0) {
    return (
      <div className="border-b border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
        <div className="container flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs font-medium">
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            Tu suscripción no está pagada: el panel está en solo lectura. Tus inquilinos siguen
            funcionando con normalidad. Si en 30 días no eliges cómo pagar, la cuenta se suspende.
          </span>
          <Link
            href="/settings/saas-billing"
            className="underline underline-offset-2 hover:opacity-80"
          >
            Elegir cómo pagar
          </Link>
        </div>
      </div>
    );
  }

  const hasSuspendedAddons = data.suspendedAddons.length > 0;
  // Regularización por soporte cuando no hay pago online: add-ons manuales o
  // plan de pago manual impagado.
  // Suspendida sin impago de Stripe (p. ej. a mano o por pago manual): también por soporte.
  const needsManualNotice =
    hasSuspendedAddons || data.planManual || (data.suspended && !data.pastDue);

  const parts: string[] = [];
  if (data.pastDue) parts.push('tu suscripción está pendiente de pago');
  if (hasSuspendedAddons) {
    const names = data.suspendedAddons.map((a) => a.name).join(', ');
    parts.push(`hay extras suspendidos por impago (${names})`);
  }
  const held =
    data.heldAmount > 0
      ? `. Tienes ${data.heldAmount.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })} de cobros a tus inquilinos retenidos y sus correos en espera hasta que regularices el pago`
      : '. Los cobros y los correos a tus inquilinos están en espera hasta que regularices el pago';
  // Promesa de pago vigente: no se le reclama hasta ese día, pero el aviso sigue.
  const promiseNote = data.promiseUntil
    ? ` Te hemos dado de plazo hasta el ${new Date(`${data.promiseUntil}T12:00:00Z`).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', timeZone: 'Europe/Madrid' })}.`
    : '';
  const message = data.suspended
    ? `tu cuenta está suspendida por un pago pendiente: el panel está en solo lectura y tus inquilinos no pueden entrar a su área de clientes${held}`
    : parts.join(' y ');

  async function notifyPayment() {
    const names = data!.suspendedAddons.map((a) => a.name).join(', ');
    const items = [
      data!.planManual ? 'la suscripción del plan' : null,
      names ? `los extras: ${names}` : null,
    ]
      .filter(Boolean)
      .join(' y ');
    try {
      await createTicket.mutateAsync({
        subject: 'Regularización de pago',
        body: `He realizado (o voy a realizar) el pago de ${items}. Por favor, confirmad la recepción y reactivad la cuenta/extras.`,
        priority: 'high',
        category: 'billing',
      });
      setNotified(true);
      toast.success(
        'Aviso enviado. Lo revisaremos y reactivaremos los extras al confirmar el pago.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar el aviso.');
    }
  }

  return (
    <div className="border-b border-red-300 bg-red-50 text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-200">
      <div className="container flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs font-medium">
        <span className="flex items-center gap-2">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
          <span className="first-letter:uppercase">
            {message}.{' '}
            {data.suspended
              ? 'Al registrarse el pago, todo vuelve a funcionar solo.'
              : data.pastDue && !data.planManual && !hasSuspendedAddons
                ? 'Actualiza tu método de pago para regularizarla.'
                : 'Regulariza el pago para reactivar la funcionalidad.'}
            {promiseNote}
          </span>
        </span>

        <span className="flex items-center gap-3">
          {/* Plan por Stripe: regularización online (portal) */}
          {(data.suspended || (data.pastDue && !data.planManual)) && (
            <Link
              href="/settings/saas-billing"
              className="underline underline-offset-2 hover:opacity-80"
            >
              {data.suspended ? 'Pagar y reactivar' : 'Actualizar método de pago'}
            </Link>
          )}
          {/* Pago manual (plan o add-ons): avisar al proveedor vía ticket */}
          {needsManualNotice &&
            (notified ? (
              <span className="flex items-center gap-1 text-red-700 dark:text-red-300">
                <Check className="size-3.5" /> Aviso enviado
              </span>
            ) : (
              <Button
                size="sm"
                variant="outline"
                className="h-6 border-red-300 bg-transparent px-2 text-xs text-red-800 hover:bg-red-100 dark:border-red-800 dark:text-red-200 dark:hover:bg-red-900/40"
                onClick={notifyPayment}
                disabled={createTicket.isPending}
              >
                He realizado el pago
              </Button>
            ))}
        </span>
      </div>
    </div>
  );
}
