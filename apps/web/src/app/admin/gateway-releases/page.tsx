'use client';

import { type GatewayReleaseChannel, type GatewayReleaseDto } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  useGatewayReleases,
  usePauseGatewayRelease,
  usePublishGatewayRelease,
  useSetGatewayRollout,
} from '@/lib/admin/gateway-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const CHANNEL_LABEL: Record<GatewayReleaseChannel, string> = {
  testing: 'Publicada para pruebas',
  stable: 'Publicada para todos',
};

/**
 * Versiones del programa del gateway. La CI del repositorio del gateway las sube firmadas;
 * aquí se publican primero para el grupo de pruebas y después para todos. Cada gateway la
 * instala de 03:00 a 05:00 en su hora y, si no conecta con ella, vuelve solo a la anterior.
 */
export default function GatewayReleasesPage() {
  const releases = useGatewayReleases();
  const canEdit = useIsSuperadmin();

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold">Versiones del gateway</h1>
        <p className="text-sm text-muted-foreground">
          Cada versión llega firmada desde la CI del gateway. Publícala primero para el grupo de
          pruebas (los gateways con «Actualizaciones: Pruebas» en la ficha de su negocio) y, cuando
          funcione, para todos. Se instalan de 03:00 a 05:00 en la hora de cada centro y, si un
          gateway no conecta con la versión nueva, vuelve solo a la anterior. Puedes ofrecerla por
          tandas (10 → 50 → 100 %): si dos gateways vuelven atrás en 48 h, la versión se para sola.
        </p>
      </div>
      {releases.isError ? (
        <AdminError onRetry={() => void releases.refetch()} />
      ) : !releases.data ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : releases.data.length === 0 ? (
        <Card>
          <CardContent className="py-6 text-sm text-muted-foreground">
            Aún no hay versiones. Se suben solas al crear una etiqueta <code>v1.2.3</code> en el
            repositorio del gateway (necesita <code>GATEWAY_RELEASE_TOKEN</code> y{' '}
            <code>GATEWAY_RELEASE_PUBLIC_KEY</code> en el API).
          </CardContent>
        </Card>
      ) : (
        releases.data.map((r) => <ReleaseItem key={r.id} release={r} canEdit={canEdit} />)
      )}
    </div>
  );
}

function ReleaseItem({ release: r, canEdit }: { release: GatewayReleaseDto; canEdit: boolean }) {
  const publish = usePublishGatewayRelease();
  const rollout = useSetGatewayRollout();
  const pause = usePauseGatewayRelease();
  const ask = useConfirm();

  async function set(channel: GatewayReleaseChannel | null) {
    const text =
      channel === 'stable'
        ? {
            title: `¿Publicar la ${r.version} para todos?`,
            description:
              'Todos los gateways que no estén en «Sin actualizar» la instalarán esta madrugada.',
            ok: 'Publicar para todos',
          }
        : channel === 'testing'
          ? {
              title: `¿Publicar la ${r.version} para pruebas?`,
              description:
                'Solo la instalan los gateways con «Actualizaciones: Pruebas», esta madrugada.',
              ok: 'Publicar para pruebas',
            }
          : {
              title: `¿Retirar la ${r.version}?`,
              description:
                'No se ofrece a nadie más. Los gateways que ya la llevan pasan a la versión publicada anterior esta madrugada.',
              ok: 'Retirar',
            };
    const ok = await ask({
      title: text.title,
      description: text.description,
      confirmLabel: text.ok,
      destructive: channel === null,
    });
    if (!ok) return;
    try {
      await publish.mutateAsync({ id: r.id, channel });
      toast.success(channel ? 'Versión publicada.' : 'Versión retirada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido.');
    }
  }

  async function setPercent(percent: number) {
    if (percent === r.rolloutPercent) return;
    const ok = await ask({
      title: `¿Ofrecer la ${r.version} al ${percent} % de los gateways?`,
      description:
        percent < r.rolloutPercent
          ? 'Los que ya la tienen la conservan; solo se deja de ofrecer a quien aún no la ha recibido.'
          : 'El reparto es estable: los que ya la tienen la conservan y se suman los que entran con el nuevo porcentaje. Se instalan esta madrugada.',
      confirmLabel: 'Cambiar el porcentaje',
    });
    if (!ok) return;
    try {
      await rollout.mutateAsync({ id: r.id, percent });
      toast.success(`Ahora se ofrece al ${percent} %.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido.');
    }
  }

  async function togglePause() {
    const stopping = !r.paused;
    const ok = await ask({
      title: stopping ? `¿Parar la ${r.version}?` : `¿Reanudar la ${r.version}?`,
      description: stopping
        ? 'Deja de ofrecerse a nadie. Los gateways que ya la tienen la conservan.'
        : 'Vuelve a ofrecerse con su porcentaje. Los fallos anteriores no cuentan para volver a pararla sola.',
      confirmLabel: stopping ? 'Parar' : 'Reanudar',
      destructive: stopping,
    });
    if (!ok) return;
    try {
      await pause.mutateAsync({ id: r.id, pause: stopping });
      toast.success(stopping ? 'Versión parada.' : 'Versión reanudada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido.');
    }
  }

  const received = r.installed + r.failed;
  const bar = (n: number) => (r.audience > 0 ? Math.min(100, (n / r.audience) * 100) : 0);

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          Versión {r.version}
          {r.paused && <Badge variant="destructive">Parada</Badge>}
          {r.channel ? (
            <Badge variant={r.channel === 'stable' ? 'default' : 'secondary'}>
              {CHANNEL_LABEL[r.channel]}
            </Badge>
          ) : (
            <Badge variant="outline">Sin publicar</Badge>
          )}
        </CardTitle>
        <CardDescription>
          Subida el {formatDateTime(r.createdAt)} · {r.files.map((f) => f.arch).join(', ')} ·{' '}
          {r.installed} {r.installed === 1 ? 'gateway la lleva' : 'gateways la llevan'}
          {r.failed > 0 && (
            <span className="text-destructive">
              {' '}
              · {r.failed} {r.failed === 1 ? 'volvió' : 'volvieron'} a la anterior
            </span>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 pt-0 text-sm">
        {r.notes && <p className="whitespace-pre-line text-muted-foreground">{r.notes}</p>}
        {r.paused && (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive">
            {r.pausedReason ?? 'Parada.'}
            {r.pausedAt ? ` (${formatDateTime(r.pausedAt)})` : ''} No se ofrece a ningún gateway.
          </p>
        )}
        {r.channel && (
          <div className="space-y-2">
            <div
              className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
              role="img"
              aria-label={`${r.installed} instalada, ${r.failed} vuelta atrás, ${r.eligible} a las que se ofrece, de ${r.audience}`}
            >
              <div className="bg-green-600" style={{ width: `${bar(r.installed)}%` }} />
              <div className="bg-destructive" style={{ width: `${bar(r.failed)}%` }} />
              <div
                className="bg-primary/40"
                style={{ width: `${bar(Math.max(0, r.eligible - received))}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Se ofrece al {r.rolloutPercent} % ({r.eligible} de {r.audience}{' '}
              {r.audience === 1 ? 'gateway' : 'gateways'} del grupo) · instalada en {r.installed} ·
              vuelta atrás en {r.failed}
            </p>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">Subir a:</span>
                {[10, 25, 50, 100].map((p) => (
                  <Button
                    key={p}
                    size="sm"
                    variant={p === r.rolloutPercent ? 'default' : 'outline'}
                    disabled={rollout.isPending || p === r.rolloutPercent}
                    onClick={() => void setPercent(p)}
                  >
                    {p} %
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            {r.channel !== 'testing' && (
              <Button
                size="sm"
                variant="outline"
                disabled={publish.isPending}
                onClick={() => void set('testing')}
              >
                Publicar para pruebas
              </Button>
            )}
            {r.channel !== 'stable' && (
              <Button size="sm" disabled={publish.isPending} onClick={() => void set('stable')}>
                Publicar para todos
              </Button>
            )}
            {r.channel && (
              <Button
                size="sm"
                variant={r.paused ? 'default' : 'outline'}
                disabled={pause.isPending}
                onClick={() => void togglePause()}
              >
                {r.paused ? 'Reanudar' : 'Parar'}
              </Button>
            )}
            {r.channel && (
              <Button
                size="sm"
                variant="ghost"
                disabled={publish.isPending}
                onClick={() => void set(null)}
              >
                Retirar
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
