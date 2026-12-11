'use client';

import { type WebhookDto } from '@storageos/shared';
import { useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime, plural } from '@/lib/format';
import { useRetryFailedWebhookDeliveries, useSendWebhookTest } from '@/lib/integrations/hooks';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.body.message : fallback;
}

/** Aviso de un webhook en pausa (con cómo reactivarlo) o que está fallando. */
export function WebhookHealthNotice({ webhook }: { webhook: WebhookDto }) {
  const test = useSendWebhookTest(webhook.id);
  const [sent, setSent] = useState(false);

  if (!webhook.isActive) return null;
  if (!webhook.pausedAt) {
    if (!webhook.failingSince) return null;
    return (
      <p className="text-xs text-amber-700 dark:text-amber-400">
        Está fallando desde el {formatDateTime(webhook.failingSince)}. Si sigue así un día entero,
        lo pausaremos.
      </p>
    );
  }

  const send = async () => {
    try {
      await test.mutateAsync({ event: 'ping' });
      setSent(true);
      toast.success('Prueba enviada. Si tu servidor responde bien, se reactiva en unos segundos.');
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo enviar la prueba.'));
    }
  };

  return (
    <Alert variant="destructive">
      <AlertTitle>En pausa desde el {formatDateTime(webhook.pausedAt)}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>
          Llevaba un día sin responder bien a ningún aviso. No le estamos enviando nada: lo que pase
          mientras tanto queda guardado como fallido y podrás reintentarlo.
        </p>
        <Button size="sm" onClick={() => void send()} disabled={test.isPending}>
          {test.isPending ? 'Enviando…' : 'Enviar prueba y reactivar'}
        </Button>
        {sent && (
          <p role="status">Si sigue en pausa en un minuto, mira el error de la prueba en envíos.</p>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** «Reintentar todos los fallidos», con confirmación. */
export function RetryFailedButton({ webhook }: { webhook: WebhookDto }) {
  const retry = useRetryFailedWebhookDeliveries(webhook.id);
  const ask = useConfirm();
  if (!webhook.isActive || webhook.pausedAt || webhook.failedDeliveries === 0) return null;

  const count = plural(webhook.failedDeliveries, 'envío fallido', 'envíos fallidos');
  const run = async () => {
    const ok = await ask({
      title: `¿Reintentar ${count}?`,
      description:
        'Se vuelven a enviar a tu dirección, del más antiguo al más reciente, con el mismo contenido que tenían.',
      confirmLabel: 'Reintentar',
    });
    if (!ok) return;
    try {
      const { queued, remaining } = await retry.mutateAsync();
      toast.success(
        `${plural(queued, 'envío puesto', 'envíos puestos')} en cola.` +
          (remaining > 0 ? ` Quedan ${remaining}: vuelve a pulsar para seguir.` : ''),
      );
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudieron reintentar.'));
    }
  };

  return (
    <Button variant="outline" size="sm" onClick={() => void run()} disabled={retry.isPending}>
      Reintentar todos los fallidos ({webhook.failedDeliveries})
    </Button>
  );
}
