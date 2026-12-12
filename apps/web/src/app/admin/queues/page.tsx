'use client';

import { ADMIN_QUEUE_INFO, JOB_EXPIRY_HOURS, type AdminQueueStatusDto } from '@storageos/shared';
import { AlertTriangle, CheckCircle2, Pause, Play, RotateCw, Trash2, XCircle } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { CronsSection } from './crons-section';
import { count, errorText, formatDate } from './format';
import { LoadState, useAgo } from './load-state';
import { MaintenanceCard } from './maintenance-card';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  fetchRetryPreview,
  useAdminFailedJobs,
  useAdminQueues,
  useAdminSystemHealth,
  useQueueCleanFailed,
  useQueueJobAction,
  useQueueJobData,
  useQueuePause,
  useQueueRetryFailed,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';

export default function AdminQueuesPage() {
  const queues = useAdminQueues();
  const health = useAdminSystemHealth();

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Sistema y colas</h1>
        <p className="text-sm text-muted-foreground">
          Salud de la infraestructura, trabajos en segundo plano y tareas programadas. Se actualiza
          solo.
        </p>
      </div>

      <MaintenanceCard />

      <HealthSection health={health} />

      <section className="space-y-4">
        <h2 className="text-sm font-medium text-muted-foreground">Colas de trabajos</h2>
        <LoadState query={queues} what="las colas" />
        {queues.data && <QueuesTable queues={queues.data} />}
      </section>

      <CronsSection />
    </div>
  );
}

function HealthSection({ health }: { health: ReturnType<typeof useAdminSystemHealth> }) {
  const ago = useAgo(health.data ? new Date(health.data.checkedAt).getTime() : Date.now());
  return (
    <section>
      <h2 className="mb-2 text-sm font-medium text-muted-foreground">
        Salud del sistema{health.data ? ` · comprobado ${ago}` : ''}
      </h2>
      <LoadState query={health} what="el estado del sistema" />
      {health.data && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {health.data.services.map((s) => {
            const up = s.status === 'up';
            const warning = up && s.warning;
            const detail = s.heartbeatAt ? `Última señal: ${formatDate(s.heartbeatAt)}` : s.detail;
            return (
              <Card
                key={s.key}
                className={!up ? 'border-destructive/50' : warning ? 'border-amber-500/60' : ''}
              >
                <CardContent className="flex items-start gap-3 p-4">
                  {!up ? (
                    <XCircle className="mt-0.5 size-5 shrink-0 text-destructive" />
                  ) : warning ? (
                    <AlertTriangle className="mt-0.5 size-5 shrink-0 text-amber-500" />
                  ) : (
                    <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600" />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{s.label}</span>
                      <Badge variant={up ? 'secondary' : 'destructive'}>
                        {!up ? 'Caído' : warning ? 'Casi lleno' : 'Operativo'}
                      </Badge>
                    </div>
                    {s.latencyMs !== null && (
                      <div className="text-xs text-muted-foreground">
                        Responde en {s.latencyMs} ms
                      </div>
                    )}
                    {typeof s.usagePct === 'number' && (
                      <div
                        className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted"
                        role="meter"
                        aria-label="Memoria usada"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={s.usagePct}
                      >
                        <div
                          className={`h-full ${warning ? 'bg-amber-500' : 'bg-emerald-600'}`}
                          style={{ width: `${Math.min(s.usagePct, 100)}%` }}
                        />
                      </div>
                    )}
                    {detail && (
                      <div className="mt-0.5 break-words text-xs text-muted-foreground">
                        {detail}
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}

function QueuesTable({ queues }: { queues: AdminQueueStatusDto[] }) {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const retry = useQueueRetryFailed();
  const clean = useQueueCleanFailed();
  const [checking, setChecking] = useState<string | null>(null);

  async function onRetry(queue: AdminQueueStatusDto) {
    setChecking(queue.name);
    try {
      const preview = await fetchRetryPreview(queue.name);
      const rest = [
        preview.older > 0
          ? `${count(preview.older, 'fallo', 'fallos')} de hace más de ${preview.windowHours} horas no se ${preview.older === 1 ? 'toca' : 'tocan'}.`
          : '',
        preview.expired > 0
          ? `${count(preview.expired, 'trabajo ha caducado y no se relanza', 'trabajos han caducado y no se relanzan')}.`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
      if (preview.eligible === 0) {
        toast.info(
          `No hay nada que reintentar de las últimas ${preview.windowHours} horas. ${rest}`.trim(),
        );
        return;
      }
      const ok = await confirm({
        title: `¿Reintentar ${count(preview.eligible, 'trabajo', 'trabajos')} de «${queue.label}»?`,
        description: `Fallaron entre el ${formatDate(preview.oldestEligibleAt)} y el ${formatDate(preview.newestEligibleAt)}. Puede enviar correos o hacer cobros. ${rest}`,
        confirmLabel: 'Reintentar',
      });
      if (!ok) return;
      const res = await retry.mutateAsync(queue.name);
      toast.success(`${count(res.retried, 'trabajo reencolado', 'trabajos reencolados')}.`);
    } catch (err) {
      toast.error(errorText(err, 'No se pudo reintentar.'));
    } finally {
      setChecking(null);
    }
  }

  async function onClean(queue: AdminQueueStatusDto) {
    const ok = await confirm({
      title: `¿Eliminar ${count(queue.counts.failed, 'trabajo fallido', 'trabajos fallidos')} de «${queue.label}»?`,
      description: 'No se puede deshacer.',
      confirmLabel: 'Eliminar',
      destructive: true,
    });
    if (!ok) return;
    try {
      const res = await clean.mutateAsync(queue.name);
      toast.success(`${count(res.cleaned, 'trabajo eliminado', 'trabajos eliminados')}.`);
    } catch (err) {
      toast.error(errorText(err, 'No se pudo limpiar.'));
    }
  }

  const withFailures = queues.filter((q) => q.recentFailed.length > 0);
  // Lo que hay que mirar, primero.
  const sorted = [...queues].sort(
    (a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, 'es'),
  );

  function actions(q: AdminQueueStatusDto) {
    return (
      <div className="flex justify-end gap-1">
        <Button
          variant="outline"
          size="sm"
          disabled={checking !== null || retry.isPending || !canEdit}
          onClick={() => onRetry(q)}
        >
          <RotateCw className="mr-1 size-3.5" /> Reintentar
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={clean.isPending || !canEdit}
          onClick={() => onClean(q)}
          aria-label={`Eliminar los fallidos de ${q.label}`}
          title="Eliminar los fallidos"
          className="text-muted-foreground hover:text-destructive"
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    );
  }

  return (
    <>
      <Card className="md:hidden">
        <CardContent className="divide-y p-0">
          {sorted.map((q) => (
            <div key={q.name} className="space-y-2 p-3">
              <QueueName queue={q} />
              <p className="text-xs tabular-nums text-muted-foreground">
                En espera {q.counts.waiting} · En marcha {q.counts.active} · Programados{' '}
                {q.counts.delayed}
                {q.keepsFailed ? ` · Fallidos ${q.counts.failed}` : ''}
              </p>
              {q.counts.failed > 0 && actions(q)}
            </div>
          ))}
        </CardContent>
      </Card>
      <Card className="hidden md:block">
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cola</TableHead>
                <TableHead className="text-right">En espera</TableHead>
                <TableHead className="text-right">En marcha</TableHead>
                <TableHead className="text-right">Programados</TableHead>
                <TableHead className="text-right">Fallidos</TableHead>
                <TableHead className="text-right" title="Se guardan los 1.000 últimos, 7 días">
                  Hechos (recientes)
                </TableHead>
                <TableHead className="text-right">Acciones</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sorted.map((q) => (
                <TableRow key={q.name}>
                  <TableCell>
                    <QueueName queue={q} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{q.counts.waiting}</TableCell>
                  <TableCell className="text-right tabular-nums">{q.counts.active}</TableCell>
                  <TableCell className="text-right tabular-nums">{q.counts.delayed}</TableCell>
                  <TableCell className="text-right">
                    {!q.keepsFailed ? (
                      <span
                        className="text-xs text-muted-foreground"
                        title="Esta cola no guarda los fallidos: los errores se ven en cada proyecto de SEO."
                      >
                        Ver en SEO
                      </span>
                    ) : q.counts.failed > 0 ? (
                      <Badge variant="destructive">{q.counts.failed}</Badge>
                    ) : (
                      <span className="tabular-nums">0</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{q.counts.completed}</TableCell>
                  <TableCell className="text-right">
                    {q.counts.failed > 0 ? (
                      actions(q)
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {withFailures.map((q) => (
        <FailedJobsCard key={q.name} queue={q} />
      ))}
      {withFailures.length === 0 && (
        <p className="text-sm text-muted-foreground">No hay trabajos fallidos.</p>
      )}
    </>
  );
}

function rank(q: AdminQueueStatusDto): number {
  if (q.issues.length > 0) return 0;
  if (q.paused) return 1;
  return q.counts.failed > 0 ? 2 : 3;
}

/** Nombre, qué hace y qué le pasa. */
function QueueName({ queue: q }: { queue: AdminQueueStatusDto }) {
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-sm font-medium">{q.label}</span>
        {q.paused && (
          <Badge variant="destructive" className="ml-1">
            Pausada
          </Badge>
        )}
        <PauseButton queue={q} />
      </div>
      <div className="text-xs text-muted-foreground" title={q.name}>
        {ADMIN_QUEUE_INFO[q.name]?.description}
      </div>
      {q.paused && q.pausedAt && (
        <div className="text-xs text-muted-foreground">
          Desde el {formatDate(q.pausedAt)}
          {q.pausedBy ? ` · ${q.pausedBy}` : ''}
        </div>
      )}
      {q.issues.map((issue) => (
        <div key={issue} className="mt-1 flex items-start gap-1 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{issue}</span>
        </div>
      ))}
    </div>
  );
}

function PauseButton({ queue }: { queue: AdminQueueStatusDto }) {
  const pause = useQueuePause();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  if (!isSuperadmin) return null;
  const expires = (ADMIN_QUEUE_INFO[queue.name]?.expiring.length ?? 0) > 0;

  async function toggle() {
    if (!queue.paused) {
      const ok = await confirm({
        title: `¿Pausar «${queue.label}»?`,
        description: `Lo que entre esperará hasta que la reanudes.${expires ? ` Lo que lleve más de ${JOB_EXPIRY_HOURS} horas esperando caducará sin ejecutarse.` : ''}`,
        confirmLabel: 'Pausar',
        destructive: true,
      });
      if (!ok) return;
    }
    pause.mutate(
      { queue: queue.name, paused: !queue.paused },
      { onError: (err) => toast.error(errorText(err, 'No se pudo cambiar la cola.')) },
    );
  }

  return (
    <Button
      size="icon"
      variant="ghost"
      className="size-7"
      aria-label={queue.paused ? `Reanudar ${queue.label}` : `Pausar ${queue.label}`}
      title={queue.paused ? 'Reanudar' : 'Pausar'}
      disabled={pause.isPending}
      onClick={toggle}
    >
      {queue.paused ? <Play className="size-4" /> : <Pause className="size-4" />}
    </Button>
  );
}

/** Todos los fallos de una cola. Lo personal va tapado salvo que se pida verlo. */
function AllFailedJobs({ queue }: { queue: string }) {
  const [page, setPage] = useState(1);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const jobs = useAdminFailedJobs(queue, page);
  const reveal = useQueueJobData();
  const data = jobs.data;
  if (!data) return <LoadState query={jobs} what="los trabajos fallidos" />;
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  return (
    <div className="space-y-2">
      {data.items.map((job) => (
        <details key={job.id} className="rounded-md border p-2 text-xs">
          <summary className="cursor-pointer font-mono">
            {job.name} #{job.id} · {formatDate(job.failedAt)}
            {job.expired ? ' · caducado' : ''}
          </summary>
          <p className="mt-1 break-words">{job.failedReason ?? '—'}</p>
          <pre className="mt-1 overflow-auto whitespace-pre-wrap break-all text-muted-foreground">
            {revealed[job.id] ?? job.data}
          </pre>
          {!revealed[job.id] && (
            <button
              type="button"
              className="mt-1 text-primary hover:underline"
              disabled={reveal.isPending}
              onClick={() =>
                reveal.mutate(
                  { queue, id: job.id },
                  {
                    onSuccess: (r) => setRevealed((v) => ({ ...v, [job.id]: r.data })),
                    onError: (err) => toast.error(errorText(err, 'No se pudieron cargar.')),
                  },
                )
              }
            >
              Mostrar lo tapado (queda anotado en el registro)
            </button>
          )}
        </details>
      ))}
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          Página {data.page} de {pages} · {count(data.total, 'fallido', 'fallidos')}
        </span>
        <span className="space-x-2">
          <Button
            size="sm"
            variant="outline"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
          >
            Anterior
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={page >= pages}
            onClick={() => setPage((p) => p + 1)}
          >
            Siguiente
          </Button>
        </span>
      </div>
    </div>
  );
}

function FailedJobsCard({ queue }: { queue: AdminQueueStatusDto }) {
  const jobAction = useQueueJobAction();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [showAll, setShowAll] = useState(false);

  async function run(job: AdminQueueStatusDto['recentFailed'][number], action: 'retry' | 'remove') {
    if (action === 'remove' || job.expired) {
      const ok = await confirm({
        title:
          action === 'remove'
            ? `¿Eliminar el trabajo ${job.name} #${job.id}?`
            : 'Este trabajo ha caducado',
        description:
          action === 'remove'
            ? 'No se puede deshacer.'
            : `Lleva más de ${JOB_EXPIRY_HOURS} horas: si lo reintentas se descartará sin ejecutarse y quedará anotado.`,
        confirmLabel: action === 'remove' ? 'Eliminar' : 'Descartar',
        destructive: true,
      });
      if (!ok) return;
    }
    jobAction.mutate(
      { queue: queue.name, id: job.id, action },
      {
        onSuccess: (res) =>
          toast.success(
            action === 'remove'
              ? 'Trabajo eliminado.'
              : res.expired
                ? 'Trabajo caducado: se ha descartado.'
                : 'Trabajo reencolado.',
          ),
        onError: (err) => toast.error(errorText(err, 'No se pudo.')),
      },
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{queue.label}: últimos fallos</CardTitle>
        <CardDescription>
          Los 10 más recientes.{' '}
          {isSuperadmin && queue.counts.failed > 0 && (
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? 'Ocultar la lista completa' : 'Ver todos con sus datos'}
            </button>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 overflow-x-auto">
        {showAll && <AllFailedJobs queue={queue.name} />}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Trabajo</TableHead>
              <TableHead>Motivo</TableHead>
              <TableHead className="text-right">Intentos</TableHead>
              <TableHead className="text-right">Falló</TableHead>
              {isSuperadmin && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {queue.recentFailed.map((job) => (
              <TableRow key={job.id}>
                <TableCell className="font-mono text-xs">
                  {job.name} <span className="text-muted-foreground">#{job.id}</span>
                  {job.expired && (
                    <Badge variant="outline" className="ml-2">
                      Caducado
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="max-w-md truncate text-xs" title={job.failedReason ?? ''}>
                  {job.failedReason ?? '—'}
                </TableCell>
                <TableCell className="text-right tabular-nums">{job.attemptsMade}</TableCell>
                <TableCell className="text-right text-xs">{formatDate(job.failedAt)}</TableCell>
                {isSuperadmin && (
                  <TableCell className="whitespace-nowrap text-right">
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Reintentar ${job.id}`}
                      title="Reintentar"
                      disabled={jobAction.isPending}
                      onClick={() => run(job, 'retry')}
                    >
                      <RotateCw className="size-4" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Eliminar ${job.id}`}
                      title="Eliminar"
                      disabled={jobAction.isPending}
                      onClick={() => run(job, 'remove')}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
