'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Smartphone } from 'lucide-react';
import { toast } from 'sonner';

import type { StaffPushDeviceDto, StaffPushTestResultDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import { pushSupported } from '@/lib/push/vapid';

export const PUSH_DEVICES_KEY = ['me', 'push', 'devices'];

async function currentEndpoint(): Promise<string | null> {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription())?.endpoint ?? null;
}

const fail = (err: unknown) =>
  toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido hacer');

/** Dónde llegan los avisos al móvil: ver los dispositivos, quitarlos y probarlos. */
export function PushDevicesCard() {
  const queryClient = useQueryClient();
  const devices = useQuery({
    queryKey: PUSH_DEVICES_KEY,
    queryFn: async () => {
      const endpoint = await currentEndpoint().catch(() => null);
      const qs = endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : '';
      return apiFetch<StaffPushDeviceDto[]>(`/me/push/devices${qs}`);
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/me/push/devices/${id}`, { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_KEY }),
    onError: fail,
  });
  const test = useMutation({
    mutationFn: () => apiFetch<StaffPushTestResultDto>('/me/push/test', { method: 'POST' }),
    onSuccess: (r) => {
      if (r.sent > 0) toast.success('Prueba enviada: debería llegarte en unos segundos.');
      else toast.error('No se ha podido entregar. Desactiva los avisos y vuelve a activarlos.');
      void queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_KEY });
    },
    onError: fail,
  });

  if (devices.isError) {
    return (
      <Card>
        <CardContent className="space-y-2 pt-6 text-sm">
          <p className="text-muted-foreground">No se han podido cargar tus dispositivos.</p>
          <Button variant="outline" size="sm" onClick={() => void devices.refetch()}>
            Reintentar
          </Button>
        </CardContent>
      </Card>
    );
  }
  if (!devices.data || devices.data.length === 0) return null;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="size-4 text-primary" aria-hidden />
          Dónde te llegan
        </CardTitle>
        <CardDescription>Quita los que ya no uses.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <ul className="divide-y">
          {devices.data.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0">
                <span className="block font-medium">
                  {d.label}
                  {d.current ? ' (este)' : ''}
                </span>
                <span className="block text-muted-foreground">
                  Desde el {formatDate(d.createdAt)}
                </span>
              </span>
              {!d.current && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(d.id)}
                >
                  Quitar
                </Button>
              )}
            </li>
          ))}
        </ul>
        <Button variant="outline" size="sm" disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
          Enviarme una prueba
        </Button>
      </CardContent>
    </Card>
  );
}
