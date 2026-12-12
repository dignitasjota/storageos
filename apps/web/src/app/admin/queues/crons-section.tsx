'use client';

import {
  ADMIN_CRON_AREA_LABELS,
  ADMIN_CRON_INFO,
  ADMIN_CRON_STATE_ORDER,
  adminCronLabel,
  describeCronSchedule,
  type AdminCronRunDto,
  type AdminCronState,
  type AdminCronStatusDto,
} from '@storageos/shared';
import { Check, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { duration, errorText, formatDate } from './format';
import { LoadState } from './load-state';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useAcknowledgeAdminCron, useAdminCrons, useRemoveAdminCron } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';

const CRON_STATE: Record<AdminCronState, { label: string; bad: boolean }> = {
  failed: { label: 'Con error', bad: true },
  overdue: { label: 'Atrasada', bad: true },
  missed: { label: 'Se perdió una vez', bad: true },
  running: { label: 'En marcha', bad: false },
  ok: { label: 'Al día', bad: false },
};

const RUN_STATUS: Record<AdminCronRunDto['status'], { label: string; dot: string }> = {
  ok: { label: 'Correcta', dot: 'bg-emerald-500' },
  error: { label: 'Con error', dot: 'bg-red-500' },
  missed: { label: 'No se ejecutó', dot: 'bg-amber-500' },
};

/** Sin tildes ni mayúsculas, para buscar. */
const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

function searchText(name: string): string {
  const info = ADMIN_CRON_INFO[name];
  return plain(
    [name, info?.label, info?.description, info && ADMIN_CRON_AREA_LABELS[info.area]].join(' '),
  );
}

/** Tareas programadas: primero las que hay que mirar. */
export function CronsSection() {
  const crons = useAdminCrons();
  const [search, setSearch] = useState('');
  const [area, setArea] = useState('');
  const rows = crons.data ?? [];
  const wanted = plain(search.trim());
  const shown = rows
    .filter((c) => !wanted || searchText(c.name).includes(wanted))
    .filter((c) => !area || ADMIN_CRON_INFO[c.name]?.area === area)
    .sort(
      (a, b) =>
        ADMIN_CRON_STATE_ORDER[a.status] - ADMIN_CRON_STATE_ORDER[b.status] ||
        adminCronLabel(a.name).localeCompare(adminCronLabel(b.name), 'es'),
    );
  const bad = rows.filter((c) => CRON_STATE[c.status].bad).length;

  return (
    <section id="tareas">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-muted-foreground">
            Tareas programadas{bad > 0 ? ` · ${bad} por revisar` : ''}
          </h2>
          <p className="text-xs text-muted-foreground">Las fechas son en hora de España.</p>
        </div>
        <div className="flex w-full flex-wrap gap-2 sm:w-auto">
          <select
            aria-label="Área"
            className="h-9 rounded-md border border-input bg-background px-2 text-base sm:text-sm"
            value={area}
            onChange={(e) => setArea(e.target.value)}
          >
            <option value="">Todas las áreas</option>
            {Object.entries(ADMIN_CRON_AREA_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar una tarea"
            aria-label="Buscar una tarea"
            className="min-w-0 flex-1 sm:w-64"
          />
        </div>
      </div>
      <LoadState query={crons} what="las tareas programadas" />
      {crons.data && (
        <Card>
          <CardContent className="p-0">
            {rows.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                Aún no hay registros: aparecen cuando el API y el worker arrancan.
              </p>
            ) : shown.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">Ninguna tarea coincide.</p>
            ) : (
              <ul className="divide-y">
                {shown.map((c) => (
                  <CronRow key={c.name} cron={c} />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
    </section>
  );
}

function CronRow({ cron }: { cron: AdminCronStatusDto }) {
  const remove = useRemoveAdminCron();
  const acknowledge = useAcknowledgeAdminCron();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const label = adminCronLabel(cron.name);
  const onError = (err: unknown) => toast.error(errorText(err, 'No se pudo.'));

  async function onRemove() {
    const ok = await confirm({
      title: `¿Quitar «${label}» de la lista?`,
      description: 'Úsalo con tareas que ya no existen. Si sigue activa, volverá a salir.',
    });
    if (ok) remove.mutate(cron.name, { onError });
  }

  return (
    <li className="space-y-1 p-3 sm:p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{label}</span>
            <Badge variant={CRON_STATE[cron.status].bad ? 'destructive' : 'secondary'}>
              {CRON_STATE[cron.status].label}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{ADMIN_CRON_INFO[cron.name]?.description}</p>
        </div>
        <RunDots history={cron.history} />
      </div>
      <p className="text-xs text-muted-foreground">
        {describeCronSchedule(cron.expression, cron.timeZone)} · Última:{' '}
        {formatDate(cron.lastRunAt)}
        {cron.lastDurationMs !== null ? ` (tardó ${duration(cron.lastDurationMs)})` : ''} ·
        Siguiente: {formatDate(cron.nextRunAt)}
      </p>
      {cron.lastError && (
        <p className="break-words text-xs text-destructive">
          {cron.lastError}
          {cron.consecutiveFailures > 1 ? ` (${cron.consecutiveFailures} veces seguidas)` : ''}
          {` · Última correcta: ${formatDate(cron.lastSuccessAt)}`}
        </p>
      )}
      {cron.missedAt && (
        <p className="text-xs text-destructive">
          No se ejecutó el {formatDate(cron.missedAt)}: el proceso estaba parado.
        </p>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer py-1 text-primary">Historial y detalles</summary>
        {cron.history.length === 0 ? (
          <p className="text-muted-foreground">Todavía no hay ejecuciones anotadas.</p>
        ) : (
          <ul className="space-y-0.5">
            {cron.history.map((run) => (
              <li key={`${run.at}-${run.status}`} className="break-words">
                {formatDate(run.at)} · {RUN_STATUS[run.status].label}
                {run.durationMs !== null ? ` · ${duration(run.durationMs)}` : ''}
                {run.error ? ` · ${run.error}` : ''}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-1 break-all font-mono text-muted-foreground">
          {cron.name} · {cron.expression} ·{' '}
          {cron.processes.map((p) => (p === 'worker' ? 'Worker' : 'API')).join(' y ')}
        </p>
      </details>
      {isSuperadmin && (
        <div className="flex gap-2">
          {(cron.status === 'failed' || cron.missedAt) && (
            <Button
              size="sm"
              variant="outline"
              disabled={acknowledge.isPending}
              onClick={() => acknowledge.mutate(cron.name, { onError })}
            >
              <Check className="mr-1 size-3.5" /> Dar por visto
            </Button>
          )}
          {cron.status === 'overdue' && (
            <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={onRemove}>
              <Trash2 className="mr-1 size-3.5" /> Quitar de la lista
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/** Las últimas ejecuciones de un vistazo, la más reciente a la derecha. */
function RunDots({ history }: { history: AdminCronRunDto[] }) {
  if (history.length === 0) return null;
  const failed = history.filter((r) => r.status !== 'ok').length;
  return (
    <div
      className="flex items-center gap-0.5"
      role="img"
      aria-label={`Últimas ${history.length} ejecuciones: ${failed} con problemas`}
    >
      {[...history].reverse().map((run) => (
        <span
          key={`${run.at}-${run.status}`}
          title={`${formatDate(run.at)} · ${RUN_STATUS[run.status].label}`}
          className={`h-3 w-1.5 rounded-sm ${RUN_STATUS[run.status].dot}`}
        />
      ))}
    </div>
  );
}
