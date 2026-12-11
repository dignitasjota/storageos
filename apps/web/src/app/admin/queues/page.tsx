'use client';

import {
  ADMIN_CRON_STATE_ORDER,
  ADMIN_QUEUE_INFO,
  JOB_EXPIRY_HOURS,
  type AdminCronState,
  type AdminCronStatusDto,
  type AdminQueueStatusDto,
} from '@storageos/shared';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  Pause,
  Play,
  RotateCw,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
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
  useAcknowledgeAdminCron,
  useAdminCrons,
  useAdminFailedJobs,
  useAdminQueues,
  useAdminSystemHealth,
  useQueueCleanFailed,
  useQueueJobAction,
  useQueueJobData,
  useQueuePause,
  useQueueRetryFailed,
  useRemoveAdminCron,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

const dateTime = new Intl.DateTimeFormat('es-ES', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function formatDate(iso: string | null | undefined): string {
  return iso ? dateTime.format(new Date(iso)) : '—';
}

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString('es-ES')} ${n === 1 ? one : many}`;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.body.message : fallback;
}

/** «hace 20 s», «hace 3 min». Se actualiza solo. */
function useAgo(timestamp: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(id);
  }, []);
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 90) return `hace ${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `hace ${minutes} min` : `hace ${Math.round(minutes / 60)} h`;
}

interface Loadable {
  data: unknown;
  isError: boolean;
  isFetching: boolean;
  dataUpdatedAt: number;
  refetch: () => unknown;
}

/**
 * Un fallo al cargar no puede parecer que todo va bien: sin datos se dice; con
 * datos antiguos se avisa de que lo son.
 */
function LoadState({ query, what }: { query: Loadable; what: string }) {
  const ago = useAgo(query.dataUpdatedAt || Date.now());
  if (query.isError) {
    return (
      <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-destructive/50 p-3 text-sm">
        <AlertTriangle className="size-4 shrink-0 text-destructive" />
        <span>
          No se ha podido comprobar {what}.{query.data ? ` Lo que ves es de ${ago}.` : ''}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={query.isFetching}
          onClick={() => query.refetch()}
        >
          Reintentar
        </Button>
      </div>
    );
  }
  if (!query.data) {
    return (
      <div className="flex justify-center py-6">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  return null;
}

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
  return (
    <>
      <Card>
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
              {queues.map((q) => (
                <TableRow key={q.name}>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <span className="text-sm font-medium">{q.label}</span>
                      {q.paused && (
                        <Badge variant="destructive" className="ml-1">
                          Pausada
                        </Badge>
                      )}
                      <PauseButton queue={q} />
                    </div>
                    <div className="font-mono text-xs text-muted-foreground">{q.name}</div>
                    {q.paused && q.pausedAt && (
                      <div className="text-xs text-muted-foreground">
                        Desde el {formatDate(q.pausedAt)}
                        {q.pausedBy ? ` · ${q.pausedBy}` : ''}
                      </div>
                    )}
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

const CRON_STATE: Record<AdminCronState, { label: string; bad: boolean }> = {
  failed: { label: 'Con error', bad: true },
  overdue: { label: 'Atrasada', bad: true },
  missed: { label: 'Se perdió una vez', bad: true },
  running: { label: 'En marcha', bad: false },
  ok: { label: 'Al día', bad: false },
};

function processLabel(processes: string[]): string {
  return processes.map((p) => (p === 'worker' ? 'Worker' : 'API')).join(' y ');
}

function duration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 120_000) return `${Math.round(ms / 1000)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

/** Tareas programadas: resultado de la última ejecución y las que hay que mirar. */
function CronsSection() {
  const crons = useAdminCrons();
  const [search, setSearch] = useState('');
  const rows = crons.data ?? [];
  const wanted = search.trim().toLowerCase();
  const shown = rows
    .filter((c) => !wanted || c.name.toLowerCase().includes(wanted))
    .sort(
      (a, b) =>
        ADMIN_CRON_STATE_ORDER[a.status] - ADMIN_CRON_STATE_ORDER[b.status] ||
        a.name.localeCompare(b.name),
    );
  const bad = rows.filter((c) => CRON_STATE[c.status].bad).length;

  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-muted-foreground">
          Tareas programadas{bad > 0 ? ` · ${bad} por revisar` : ''}
        </h2>
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar una tarea"
          aria-label="Buscar una tarea"
          className="max-w-xs"
        />
      </div>
      <LoadState query={crons} what="las tareas programadas" />
      {crons.data && (
        <Card>
          <CardContent className="overflow-x-auto p-0">
            {rows.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                Aún no hay registros: aparecen cuando el API y el worker arrancan.
              </p>
            ) : shown.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">Ninguna tarea con ese nombre.</p>
            ) : (
              <CronsTable rows={shown} />
            )}
          </CardContent>
        </Card>
      )}
    </section>
  );
}

function CronsTable({ rows }: { rows: AdminCronStatusDto[] }) {
  const remove = useRemoveAdminCron();
  const acknowledge = useAcknowledgeAdminCron();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const onError = (err: unknown) => toast.error(errorText(err, 'No se pudo.'));

  async function onRemove(name: string) {
    const ok = await confirm({
      title: `¿Quitar «${name}» de la lista?`,
      description: 'Úsalo con tareas que ya no existen. Si sigue activa, volverá a salir.',
    });
    if (ok) remove.mutate(name, { onError });
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Tarea</TableHead>
          <TableHead>Estado</TableHead>
          <TableHead>Última ejecución</TableHead>
          <TableHead>Siguiente</TableHead>
          <TableHead>Programación</TableHead>
          <TableHead>Proceso</TableHead>
          {isSuperadmin && <TableHead />}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((c) => (
          <TableRow key={c.name}>
            <TableCell className="font-mono text-xs">{c.name}</TableCell>
            <TableCell className="max-w-sm">
              <Badge variant={CRON_STATE[c.status].bad ? 'destructive' : 'secondary'}>
                {CRON_STATE[c.status].label}
              </Badge>
              {c.lastError && (
                <div className="mt-1 break-words text-xs text-muted-foreground">
                  {c.lastError}
                  {c.consecutiveFailures > 1 ? ` (${c.consecutiveFailures} veces seguidas)` : ''}
                </div>
              )}
              {c.missedAt && (
                <div className="mt-1 text-xs text-muted-foreground">
                  No se ejecutó el {formatDate(c.missedAt)}: el proceso estaba parado.
                </div>
              )}
            </TableCell>
            <TableCell className="text-xs">
              {formatDate(c.lastRunAt)}
              {c.lastDurationMs !== null && (
                <div className="text-muted-foreground">Tardó {duration(c.lastDurationMs)}</div>
              )}
              {c.status === 'failed' && (
                <div className="text-muted-foreground">
                  Última correcta: {formatDate(c.lastSuccessAt)}
                </div>
              )}
            </TableCell>
            <TableCell className="text-xs">{formatDate(c.nextRunAt)}</TableCell>
            <TableCell className="text-xs">
              <span className="font-mono">{c.expression}</span>
              <div className="text-muted-foreground">
                {c.timeZone === 'Europe/Madrid' ? 'Hora de España' : (c.timeZone ?? 'UTC')}
              </div>
            </TableCell>
            <TableCell className="text-xs">{processLabel(c.processes)}</TableCell>
            {isSuperadmin && (
              <TableCell className="whitespace-nowrap text-right">
                {(c.status === 'failed' || c.missedAt) && (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Dar por visto ${c.name}`}
                    title="Dar por visto"
                    disabled={acknowledge.isPending}
                    onClick={() => acknowledge.mutate(c.name, { onError })}
                  >
                    <Check className="size-4" />
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Quitar ${c.name}`}
                  title="Quitar de la lista"
                  disabled={remove.isPending}
                  onClick={() => onRemove(c.name)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
