'use client';

import { formatSpainDateTime } from '@storageos/shared';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useAdminWebhooksCleanupRun,
  useAdminWebhooksCleanupStats,
  type WebhookCleanupStatsResponse,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatCount, plural } from '@/lib/format';

/** Los mismos límites que aplica el servidor. */
const MIN_DAYS = 7;
const MAX_DAYS = 3650;

function daysAgo(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  const days = Math.floor(ms / (24 * 60 * 60 * 1000));
  if (days === 0) return 'hoy';
  return `hace ${plural(days, 'día', 'días')}`;
}

const STATUS_LABELS: Record<string, string> = {
  success: 'Entregados',
  pending: 'Pendientes',
  failed: 'Fallidos',
};

const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  success: 'default',
  pending: 'secondary',
  failed: 'destructive',
};

export default function WebhooksCleanupPage() {
  const canEdit = useIsSuperadmin();
  const [input, setInput] = useState('');
  const typed = input.trim() === '' ? undefined : Number(input);
  const invalid =
    typed !== undefined && (!Number.isInteger(typed) || typed < MIN_DAYS || typed > MAX_DAYS);

  // Las cifras se piden cuando se deja de escribir.
  const [days, setDays] = useState<number | undefined>();
  useEffect(() => {
    if (invalid) return;
    const timer = setTimeout(() => setDays(typed), 500);
    return () => clearTimeout(timer);
  }, [typed, invalid]);

  const stats = useAdminWebhooksCleanupStats(days);
  const run = useAdminWebhooksCleanupRun();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const data = stats.data;
  /** Las cifras en pantalla corresponden a lo que hay escrito. */
  const upToDate = !invalid && days === typed && !stats.isPlaceholderData;

  function handleRun() {
    run.mutate({ olderThanDays: days }, { onSuccess: () => setConfirmOpen(false) });
  }

  const runError =
    run.error instanceof ApiError
      ? run.error.body.message
      : run.error
        ? 'No se pudo completar. Puede que siga borrando: vuelve a mirar las cifras en un momento.'
        : null;

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <header>
        <h1 className="text-2xl font-bold">Limpieza de webhooks</h1>
        <p className="text-muted-foreground text-sm">
          Los webhooks avisan a los sistemas de cada negocio y de cada aviso se guarda un envío.
          Cada noche se borran los antiguos
          {data ? ` (más de ${plural(data.retentionDays, 'día', 'días')})` : ''}; aquí puedes
          borrarlos a mano.
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Antigüedad a borrar</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="max-w-xs space-y-1">
            <Label htmlFor="older-than">Borrar los envíos de hace más de (días)</Label>
            <Input
              id="older-than"
              type="number"
              inputMode="numeric"
              min={MIN_DAYS}
              max={MAX_DAYS}
              step={1}
              placeholder={data ? String(data.retentionDays) : '30'}
              value={input}
              aria-invalid={invalid}
              aria-describedby="older-than-help"
              onChange={(e) => setInput(e.target.value)}
            />
          </div>
          <p
            id="older-than-help"
            className={`text-xs ${invalid ? 'text-destructive' : 'text-muted-foreground'}`}
          >
            Un número entero entre {MIN_DAYS} y {formatCount(MAX_DAYS)}. Vacío usa el plazo de la
            limpieza nocturna.
          </p>
        </CardContent>
      </Card>

      {stats.isLoading && (
        <div className="text-muted-foreground flex h-32 items-center justify-center">
          <Loader2 className="mr-2 size-4 animate-spin" /> Cargando…
        </div>
      )}

      {stats.isError && <AdminError onRetry={() => void stats.refetch()} />}

      {data && (
        <>
          <div className="grid gap-4 md:grid-cols-4">
            <KpiCard label="Envíos guardados" value={formatCount(data.total)} />
            <KpiCard
              label={`Se borrarían (más de ${data.olderThanDays} días)`}
              value={formatCount(data.eligibleForCleanup)}
              danger={data.eligibleForCleanup > 0}
            />
            <KpiCard label="El más antiguo" value={daysAgo(data.oldestAt)} isText />
            <KpiCard label="El más reciente" value={daysAgo(data.newestAt)} isText />
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Por estado</CardTitle>
            </CardHeader>
            <CardContent>
              {data.byStatus.length === 0 ? (
                <p className="text-muted-foreground text-sm">No hay envíos guardados.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {data.byStatus.map((b) => (
                    <Badge key={b.status} variant={STATUS_VARIANT[b.status] ?? 'outline'}>
                      {STATUS_LABELS[b.status] ?? b.status}
                      <span className="ml-2 font-mono">{formatCount(b.count)}</span>
                    </Badge>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <LastAutomaticRun run={data.lastAutomaticRun} />

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Trash2 className="size-4" />
                Borrar ahora
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-muted-foreground text-sm">
                Borra los envíos anteriores al {formatSpainDateTime(data.cutoff)}, entregados,
                fallidos o que se quedaron pendientes. No se puede deshacer. Los webhooks de cada
                negocio no se tocan.
              </p>
              <Button
                variant="destructive"
                disabled={!canEdit || !upToDate || data.eligibleForCleanup === 0}
                onClick={() => {
                  run.reset();
                  setConfirmOpen(true);
                }}
              >
                Borrar {plural(data.eligibleForCleanup, 'envío', 'envíos')}
              </Button>
              {!canEdit && (
                <p className="text-muted-foreground text-xs">
                  Solo un super admin puede borrar envíos.
                </p>
              )}

              <Dialog
                open={confirmOpen}
                // Mientras borra no se puede cerrar: cerrar no cancela nada.
                onOpenChange={(open) => !run.isPending && setConfirmOpen(open)}
              >
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle className="text-destructive flex items-center gap-2">
                      <AlertTriangle className="size-5" />
                      ¿Borrar los envíos antiguos?
                    </DialogTitle>
                    <DialogDescription>
                      Vas a borrar{' '}
                      <strong>{plural(data.eligibleForCleanup, 'envío', 'envíos')}</strong> de hace
                      más de <strong>{data.olderThanDays} días</strong>. No se puede deshacer.
                    </DialogDescription>
                  </DialogHeader>
                  {run.isPending && (
                    <p className="text-muted-foreground text-sm" role="status">
                      Borrando… puede tardar hasta un minuto.
                    </p>
                  )}
                  {runError && (
                    <p className="text-destructive text-sm" role="alert">
                      {runError}
                    </p>
                  )}
                  <DialogFooter>
                    <Button
                      variant="outline"
                      disabled={run.isPending}
                      onClick={() => setConfirmOpen(false)}
                    >
                      Cancelar
                    </Button>
                    <Button variant="destructive" onClick={handleRun} disabled={run.isPending}>
                      {run.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
                      Sí, borrar
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>

              {run.data && (
                <p className="text-sm text-emerald-600 dark:text-emerald-400" role="status">
                  Se han borrado {plural(run.data.deleted, 'envío', 'envíos')} de hace más de{' '}
                  {run.data.olderThanDays} días.
                  {run.data.remaining ? ' Quedan más: vuelve a pulsar «Borrar» para seguir.' : ''}
                </p>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function LastAutomaticRun({ run }: { run: WebhookCleanupStatsResponse['lastAutomaticRun'] }) {
  return (
    <Card className={run?.error ? 'border-destructive' : ''}>
      <CardHeader>
        <CardTitle>Última limpieza nocturna</CardTitle>
      </CardHeader>
      <CardContent className="text-sm">
        {!run ? (
          <p className="text-muted-foreground">Todavía no hay ninguna registrada.</p>
        ) : run.error ? (
          <p className="text-destructive">
            Falló el {formatSpainDateTime(run.at)}: {run.error}
          </p>
        ) : (
          <p>
            {formatSpainDateTime(run.at)}: {plural(run.deleted, 'envío borrado', 'envíos borrados')}{' '}
            (de hace más de {run.retentionDays} días).
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function KpiCard({
  label,
  value,
  danger = false,
  isText = false,
}: {
  label: string;
  value: string;
  danger?: boolean;
  isText?: boolean;
}) {
  return (
    <Card className={danger ? 'border-destructive' : ''}>
      <CardContent className="pt-6">
        <p className="text-muted-foreground text-xs uppercase tracking-wide">{label}</p>
        <p
          className={`mt-2 font-bold ${isText ? 'text-lg' : 'text-3xl'} ${
            danger ? 'text-destructive' : ''
          }`}
        >
          {value}
        </p>
      </CardContent>
    </Card>
  );
}
