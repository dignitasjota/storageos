'use client';

import { type AccessGatewayDto } from '@storageos/shared';
import { Clock, Router } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { CommissioningWizard } from '@/components/access/commissioning-wizard';
import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  useAccessGateways,
  useRemoveUnknownRef,
  useResyncController,
  useRetryGateway,
  useSetControllerClock,
  useUseFoundAddress,
} from '@/lib/access/hooks';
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

const CLOCK_ORDER: Record<string, string> = {
  pending: 'esperando al gateway',
  delivered: 'en camino',
  applied: 'hecho',
  failed: 'la controladora lo ha rechazado',
  unconfirmed: 'sin confirmar',
  expired: 'caducó sin llegar a la controladora',
};

function clockText(offset: number): string {
  const abs = Math.abs(offset);
  if (abs < 5) return 'Hora de la controladora: en hora';
  const span = abs >= 120 ? `${Math.round(abs / 60)} min` : `${abs} s`;
  return `Hora de la controladora: ${offset > 0 ? 'adelantada' : 'atrasada'} ${span}`;
}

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
  const removeRef = useRemoveUnknownRef();
  const resync = useResyncController();
  const setClock = useSetControllerClock();
  const useFound = useUseFoundAddress();
  const confirm = useConfirm();
  const [commissioning, setCommissioning] = useState<string | null>(null);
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

  async function run(fn: () => Promise<string>) {
    try {
      toast.success(await fn());
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido hacer.');
    }
  }

  async function onResync(id: string, name: string) {
    const ok = await confirm({
      title: `¿Resincronizar todo en ${name}?`,
      description:
        'TrasterOS volverá a poner en la controladora todos los códigos que deben abrir y quitará las fichas que no conoce. ' +
        'Mientras tanto algunos códigos pueden tardar unos minutos en funcionar.',
      confirmLabel: 'Resincronizar todo',
      destructive: true,
    });
    if (!ok) return;
    await run(async () => {
      await resync.mutateAsync(id);
      return 'Se va a volver a poner todo en la controladora.';
    });
  }

  async function onRemoveRef(controllerId: string, ref: string) {
    const ok = await confirm({
      title: `¿Quitar la ficha ${ref}?`,
      description:
        'Se borra de la controladora: quien la use dejará de poder abrir con ella. TrasterOS no la conocía.',
      confirmLabel: 'Quitar',
      destructive: true,
    });
    if (!ok) return;
    await run(async () => {
      await removeRef.mutateAsync({ controllerId, ref });
      return 'Se va a quitar de la controladora.';
    });
  }

  return (
    <section className="space-y-3" aria-label="Gateways">
      {commissioning && (
        <CommissioningWizard
          gatewayId={commissioning}
          open
          onOpenChange={(o) => !o && setCommissioning(null)}
        />
      )}
      {gateways.data.map((g) => (
        <div key={g.id} className="space-y-3 rounded-md border p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-2 font-medium">
              <Router className="size-4 shrink-0 text-muted-foreground" />
              Gateway de {g.facilityName}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {g.commissionedAt && (
                <span className="text-xs text-muted-foreground">
                  En marcha desde el {formatDateTime(g.commissionedAt)}
                </span>
              )}
              {canManage && g.state !== 'not_installed' && (
                <Button
                  size="sm"
                  variant={g.commissionedAt ? 'ghost' : 'outline'}
                  onClick={() => setCommissioning(g.id)}
                >
                  {g.commissionedAt ? 'Repetir la prueba' : 'Poner en marcha un centro'}
                </Button>
              )}
              <Badge variant={STATE[g.state].variant}>{STATE[g.state].label}</Badge>
            </div>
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
              {c.foundAddress && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                  <p>
                    No responde donde está configurada. La encontramos en{' '}
                    <span className="font-mono">{c.foundAddress}</span>.
                  </p>
                  {canManage && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={useFound.isPending}
                      onClick={() =>
                        void run(async () => {
                          await useFound.mutateAsync(c.id);
                          return 'Dirección actualizada: el gateway la usa en unos segundos.';
                        })
                      }
                    >
                      Usar esta
                    </Button>
                  )}
                </div>
              )}
              {c.certChanged && (
                <p className="rounded-md border border-destructive/50 bg-destructive/10 p-2 text-xs text-destructive">
                  La controladora presenta un certificado distinto del que se fijó la primera vez.
                  El gateway no se conecta a ella hasta que el soporte de TrasterOS lo compruebe y
                  lo acepte: avísanos si no la has sustituido ni reiniciado.
                </p>
              )}
              {c.issues.map((i, n) => (
                <p key={`${i.credentialId}-${n}`} className="text-xs text-destructive">
                  {i.holderName}: {i.error}
                </p>
              ))}
              {c.clockOffsetSeconds !== null && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <p
                    className={
                      Math.abs(c.clockOffsetSeconds) >= 120
                        ? 'flex items-center gap-1 text-destructive'
                        : 'flex items-center gap-1 text-muted-foreground'
                    }
                  >
                    <Clock className="size-3.5" />
                    {clockText(c.clockOffsetSeconds)}
                    {c.clockCheckedAt ? ` · leída ${formatDateTime(c.clockCheckedAt)}` : ''}
                  </p>
                  {c.clockOrder && (
                    <p className="text-muted-foreground">
                      Poner en hora: {CLOCK_ORDER[c.clockOrder.status]}
                      {c.clockOrder.error ? ` (${c.clockOrder.error})` : ''}
                    </p>
                  )}
                </div>
              )}
              {c.unknownCount > 0 && (
                <div className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                  <p className="font-medium">Fichas que TrasterOS no conoce ({c.unknownCount})</p>
                  <p>
                    Están en la controladora y no corresponden a ningún acceso. Quita las que no
                    deban abrir.
                  </p>
                  <ul className="space-y-1">
                    {c.unknownRefs.map((u) => (
                      <li key={u.ref} className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          <span className="font-mono">{u.ref}</span> · vista por primera vez{' '}
                          {formatDateTime(u.firstSeenAt)}
                        </span>
                        {canManage && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={removeRef.isPending}
                            onClick={() => void onRemoveRef(c.id, u.ref)}
                          >
                            Quitar
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                  {c.unknownCount > c.unknownRefs.length && (
                    <p>Y {c.unknownCount - c.unknownRefs.length} más.</p>
                  )}
                </div>
              )}
              {canManage && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {c.clockOffsetSeconds !== null && g.state === 'online' && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={setClock.isPending}
                      onClick={() =>
                        void run(async () => {
                          await setClock.mutateAsync(c.id);
                          return 'Se va a poner la controladora en hora.';
                        })
                      }
                    >
                      Poner en hora
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={resync.isPending}
                    onClick={() => void onResync(c.id, c.name)}
                  >
                    Resincronizar todo
                  </Button>
                </div>
              )}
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
