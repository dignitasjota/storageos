'use client';

import { KeyRound, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import {
  usePendingRevocations,
  useResolveRevocation,
  useRetryRevocation,
} from '@/lib/access/hooks';
import { ApiError } from '@/lib/auth/api';
import { useHasPermission } from '@/lib/auth/hooks';
import { formatDateTime } from '@/lib/format';

/**
 * Acceso del inquilino anterior que sigue en un terminal (no respondía al
 * quitarlo). Mientras esté, el trastero no se vuelve a alquilar: sin conexión,
 * el terminal valida solo y esa persona podría seguir abriendo.
 */
export function UnitPendingRevocations({ unitId }: { unitId: string }) {
  const canRead = useHasPermission('access:read');
  const canManage = useHasPermission('access:manage');
  const pending = usePendingRevocations(unitId, canRead);
  const retry = useRetryRevocation();
  const resolve = useResolveRevocation();
  const ask = useConfirm();

  const items = pending.data ?? [];
  if (!canRead || items.length === 0) return null;

  const onRetry = async (syncId: string) => {
    try {
      const res = await retry.mutateAsync(syncId);
      if (res.removed) toast.success('Acceso quitado del terminal');
      else toast.error('El terminal sigue sin responder. Se volverá a intentar solo.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo reintentar');
    }
  };

  const onResolve = async (syncId: string, deviceName: string, holderName: string) => {
    const res = await ask({
      title: `¿Lo has quitado a mano de «${deviceName}»?`,
      description: `Solo si el acceso de ${holderName} ya no está en el terminal (borrado desde su propia pantalla o terminal sustituido). Quedará en el registro de actividad.`,
      confirmLabel: 'Marcar como quitado',
      input: {
        label: 'Cómo se ha quitado',
        placeholder: 'p. ej. Borrado a mano desde la pantalla del terminal',
        required: true,
      },
    });
    if (!res) return;
    try {
      await resolve.mutateAsync({ syncId, reason: res.value });
      toast.success('Marcado como quitado');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo marcar');
    }
  };

  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
      <p className="flex items-center gap-2 font-medium">
        <KeyRound className="size-4 shrink-0" />
        No se puede volver a alquilar todavía
      </p>
      <p className="mt-1">
        Un terminal no ha confirmado que ha quitado el acceso de quien tenía este trastero. Sin
        conexión, el terminal valida solo y esa persona podría seguir abriendo. Se vuelve a intentar
        solo cada 15 minutos.
      </p>
      <ul className="mt-2 space-y-2">
        {items.map((p) => (
          <li
            key={p.syncId}
            className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-background/60 p-2 dark:border-amber-900"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {p.holderName} · {p.deviceName}
              </p>
              <p className="text-xs opacity-80">
                Desde el {formatDateTime(p.since)}
                {p.lastError ? ` · ${p.lastError}` : ''}
              </p>
            </div>
            {canManage && (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={retry.isPending}
                  onClick={() => void onRetry(p.syncId)}
                >
                  <RefreshCw className="size-4" />
                  Reintentar
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={resolve.isPending}
                  onClick={() => void onResolve(p.syncId, p.deviceName, p.holderName)}
                >
                  Marcar como quitado
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
