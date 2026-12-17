'use client';

import { type AccessGatewayDto } from '@storageos/shared';
import { Router } from 'lucide-react';
import { toast } from 'sonner';

import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useAccessGateways, useRetryGateway } from '@/lib/access/hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const STATE: Record<
  AccessGatewayDto['state'],
  { label: string; variant: 'default' | 'secondary' | 'destructive' }
> = {
  online: { label: 'Conectado', variant: 'default' },
  offline: { label: 'Sin conexión', variant: 'destructive' },
  not_installed: { label: 'Sin instalar', variant: 'secondary' },
};

/** El equipo de cada local que lleva los códigos a las puertas, y lo que no ha llegado. */
export function GatewayStatus({
  facilityId,
  canManage,
}: {
  facilityId: string | undefined;
  canManage: boolean;
}) {
  const gateways = useAccessGateways(facilityId);
  const retry = useRetryGateway();
  if (gateways.isError && !gateways.data) {
    return <SectionError onRetry={() => void gateways.refetch()} />;
  }
  if (!gateways.data?.length) return null;

  async function onRetry(id: string) {
    try {
      const { retried } = await retry.mutateAsync(id);
      toast.success(
        retried === 1 ? 'Se va a reintentar 1 código.' : `Se van a reintentar ${retried} códigos.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido reintentar.');
    }
  }

  return (
    <section className="space-y-3" aria-label="Gateways">
      {gateways.data.map((g) => (
        <div key={g.id} className="space-y-3 rounded-md border p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-2 font-medium">
              <Router className="size-4 shrink-0 text-muted-foreground" />
              Gateway de {g.facilityName}
            </p>
            <Badge variant={STATE[g.state].variant}>{STATE[g.state].label}</Badge>
          </div>
          {g.state === 'offline' && (
            <p className="text-muted-foreground">
              Los códigos que ya están en las puertas siguen abriendo. Los nuevos, los cortes y
              abrir a distancia esperan a que vuelva
              {g.lastSeenAt ? ` (última conexión: ${formatDateTime(g.lastSeenAt)})` : ''}. Comprueba
              que el equipo tiene corriente e internet.
            </p>
          )}
          {g.state === 'not_installed' && (
            <p className="text-muted-foreground">
              Falta instalar el equipo en el local. Hasta entonces los códigos no llegan a sus
              puertas.
            </p>
          )}
          {g.controllers.map((c) => (
            <div key={c.id} className="space-y-1 border-t pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p>
                  {c.doors.length > 0 ? c.doors.join(' · ') : c.name}
                  {g.state === 'online' && !c.isOnline && (
                    <span className="ml-2 text-destructive">
                      No responde{c.lastError ? `: ${c.lastError}` : ''}
                    </span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {c.codesPending + c.codesFailed === 0
                    ? 'Todos los códigos están al día'
                    : [
                        c.codesPending > 0 ? `${c.codesPending} en camino` : null,
                        c.codesFailed > 0 ? `${c.codesFailed} con problemas` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                </p>
              </div>
              {c.issues.map((i, n) => (
                <p key={`${i.credentialId}-${n}`} className="text-xs text-destructive">
                  {i.holderName}: {i.error}
                </p>
              ))}
            </div>
          ))}
          {canManage && g.controllers.some((c) => c.codesFailed > 0) && (
            <Button
              size="sm"
              variant="outline"
              disabled={retry.isPending}
              onClick={() => void onRetry(g.id)}
            >
              Reintentar los que han fallado
            </Button>
          )}
        </div>
      ))}
    </section>
  );
}
