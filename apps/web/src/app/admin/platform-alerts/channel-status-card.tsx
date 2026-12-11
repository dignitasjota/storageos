'use client';

import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import type { AdminAlertChannelStatusDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAlertChannels, useTestAlertChannels } from '@/lib/admin/alert-center-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

function describe(c: AdminAlertChannelStatusDto): { dot: string; text: string } {
  if (!c.configured) return { dot: 'bg-muted-foreground/40', text: 'Sin configurar' };
  if (c.blocked) {
    return {
      dot: 'bg-red-500',
      text: 'Dirección bloqueada por un rebote o una queja: no le llega nada',
    };
  }
  if (c.failing) {
    return {
      dot: 'bg-red-500',
      text: `Falló el ${formatDateTime(c.lastFailAt!)}${c.lastError ? `: ${c.lastError}` : ''}`,
    };
  }
  if (!c.lastOkAt) return { dot: 'bg-amber-500', text: 'Aún no se ha enviado nada por aquí' };
  return {
    dot: 'bg-emerald-500',
    text: `Último envío correcto: ${formatDateTime(c.lastOkAt)}${
      c.lastFailAt ? ` · último fallo: ${formatDateTime(c.lastFailAt)}` : ''
    }`,
  };
}

/** Si los avisos están llegando: cada canal con su último envío. */
export function ChannelStatusCard() {
  const canEdit = useIsSuperadmin();
  const channels = useAlertChannels();
  const test = useTestAlertChannels();

  function runTest() {
    test.mutate(undefined, {
      onSuccess: (results) => {
        const failed = results.filter((r) => !r.ok);
        if (results.length === 0) {
          toast.info('No hay ningún canal configurado.');
        } else if (failed.length === 0) {
          toast.success(`Prueba enviada: ${results.map((r) => r.label).join(', ')}.`);
        } else {
          toast.error(`No ha llegado a: ${failed.map((r) => r.label).join(', ')}.`, {
            description: failed
              .map((r) => r.error)
              .filter(Boolean)
              .join(' · '),
          });
        }
      },
      onError: (err) => toast.error(err instanceof ApiError ? err.body.message : 'Error'),
    });
  }

  return (
    <Card className="max-w-3xl">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div className="space-y-1.5">
          <CardTitle className="text-base">¿Te están llegando?</CardTitle>
          <CardDescription>El último envío de cada canal.</CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={runTest} disabled={!canEdit || test.isPending}>
          {test.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
          Probar todos
        </Button>
      </CardHeader>
      <CardContent>
        {channels.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : !channels.data ? (
          <AdminError
            onRetry={() => void channels.refetch()}
            message="No se ha podido cargar el estado de los canales."
          />
        ) : (
          <ul className="divide-y text-sm">
            {channels.data.map((c) => {
              const state = describe(c);
              return (
                <li key={c.key} className="flex items-start gap-3 py-2">
                  <span
                    className={`mt-1.5 size-2 shrink-0 rounded-full ${state.dot}`}
                    aria-hidden
                  />
                  <div className="min-w-0">
                    <p className="break-all font-medium">{c.label}</p>
                    <p className="break-words text-xs text-muted-foreground">{state.text}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
