'use client';

import {
  PRODUCT_UPDATE_ROLE_LABELS,
  PRODUCT_UPDATES_DIGEST_REASON_LABELS,
  PRODUCT_UPDATES_DIGEST_REASONS,
  type ProductUpdatesDigestOverviewDto,
  type ProductUpdatesDigestReason,
  type ProductUpdatesDigestRunDto,
} from '@storageos/shared';
import { Download, Eye, Loader2, Mail, Send, Users } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { adminApiFetchBlob } from '@/lib/admin/api';
import {
  useProductUpdatesDigest,
  useProductUpdatesDigestAudience,
  useProductUpdatesDigestPreview,
  useSendProductUpdatesDigest,
  useSendProductUpdatesDigestTest,
} from '@/lib/admin/product-updates-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatCount } from '@/lib/format';

/** «1 usuario», «3 usuarios». */
function users(n: number): string {
  return `${formatCount(n)} ${n === 1 ? 'usuario' : 'usuarios'}`;
}

/** Fecha y hora en hora de España: «2 de enero, 09:00». */
function madridDateTime(iso: string): string {
  return new Date(iso).toLocaleString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** AAAA-MM del mes en curso en hora de España. */
function currentMonthKey(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  return `${y}-${m}`;
}

/** «Fuera: 3 de baja · 2 sin novedades para ellos…» */
function excludedSummary(excluded: Partial<Record<ProductUpdatesDigestReason, number>>): string {
  return PRODUCT_UPDATES_DIGEST_REASONS.filter((r) => (excluded[r] ?? 0) > 0)
    .map((r) => `${PRODUCT_UPDATES_DIGEST_REASON_LABELS[r]}: ${formatCount(excluded[r] ?? 0)}`)
    .join(' · ');
}

function stateText(d: ProductUpdatesDigestOverviewDto): string {
  const next = d.nextAutoRunAt ? madridDateTime(d.nextAutoRunAt) : null;
  switch (d.state) {
    case 'done':
      return `El resumen de ${d.monthLabel} ya salió. El próximo sale solo el ${next} (hora de España).`;
    case 'retrying':
      return `El último intento del resumen de ${d.monthLabel} falló: se repite solo el ${next} (hora de España), hasta el día 5.`;
    case 'missed':
      return d.updates > 0
        ? `El resumen de ${d.monthLabel} no llegó a salir entero y ya no se repite solo: envíalo con «Enviar ahora». El próximo sale el ${next}.`
        : `No hubo novedades en ${d.monthLabel}. El próximo resumen sale el ${next} (hora de España).`;
    default:
      return d.updates > 0
        ? `El resumen de ${d.monthLabel} (${d.updates === 1 ? '1 novedad' : `${d.updates} novedades`}) sale solo el ${next} (hora de España). Si ese día falla, se repite hasta el día 5.`
        : `No hay novedades publicadas en ${d.monthLabel}: el ${next} no se enviará nada.`;
  }
}

const STATE_BADGE: Record<ProductUpdatesDigestOverviewDto['state'], string> = {
  done: 'Enviado',
  pending: 'Pendiente',
  retrying: 'Reintentando',
  missed: 'Sin enviar',
};

/**
 * Resumen mensual de novedades: estado, vista previa, prueba, a quién llega y
 * el registro de cada envío.
 */
export function ProductUpdatesDigestCard({ canEdit }: { canEdit: boolean }) {
  const confirm = useConfirm();
  const digest = useProductUpdatesDigest();
  const sendNow = useSendProductUpdatesDigest();
  const sendTest = useSendProductUpdatesDigestTest();
  const [dialog, setDialog] = useState<'preview' | 'audience' | null>(null);
  // '' = el mes anterior (el que toca enviar); el mes en curso, para ver cómo va.
  const [month, setMonth] = useState('');
  const thisMonth = useMemo(currentMonthKey, []);

  async function onSendNow() {
    const d = digest.data;
    if (
      !(await confirm({
        title: `¿Enviar ya el resumen de ${d?.monthLabel ?? 'el mes pasado'}?`,
        description:
          'Le llega a cada usuario con las novedades de ese mes que le tocan, salvo a quien ya lo recibió, se dio de baja o tiene la dirección bloqueada. Normalmente sale solo el día 2. Antes puedes ver a quién llega.',
        confirmLabel: 'Enviar',
      }))
    )
      return;
    try {
      const res = await sendNow.mutateAsync();
      toast.success(
        res.updates === 0
          ? `No hubo novedades en ${res.monthLabel}: no se ha enviado nada.`
          : res.sent === 0 && !res.skipped && !res.failed
            ? `Todos los que debían recibir el resumen de ${res.monthLabel} ya lo tenían.`
            : `Resumen de ${res.monthLabel} enviado a ${users(res.sent)}.${
                res.skipped
                  ? ` ${res.skipped === 1 ? 'Uno no' : `${res.skipped} no`} lo recibe por tener la dirección bloqueada o repetida en otro negocio.`
                  : ''
              }${res.failed ? ` ${res.failed} no se pudieron encolar: se reintentan en la siguiente pasada.` : ''}`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
    }
  }

  async function onTest() {
    try {
      const res = await sendTest.mutateAsync(month);
      toast.success(
        `Prueba del resumen de ${res.monthLabel} enviada a ${res.to} (${res.updates === 1 ? '1 novedad' : `${res.updates} novedades`}).`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar la prueba.');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">Resumen mensual por correo</CardTitle>
          {digest.data && (
            <Badge variant={digest.data.state === 'done' ? 'secondary' : 'outline'}>
              {STATE_BADGE[digest.data.state]}
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {digest.isError ? (
          <AdminError onRetry={() => void digest.refetch()} />
        ) : digest.isLoading || !digest.data ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : (
          <p className="text-sm text-muted-foreground">{stateText(digest.data)}</p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Select value={month || 'prev'} onValueChange={(v) => setMonth(v === 'prev' ? '' : v)}>
            <SelectTrigger className="w-full sm:w-auto sm:min-w-64" aria-label="Mes del resumen">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="prev">
                {digest.data ? `Mes pasado (${digest.data.monthLabel})` : 'Mes pasado'}
              </SelectItem>
              <SelectItem value={thisMonth}>Lo que va de este mes</SelectItem>
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" onClick={() => setDialog('preview')}>
            <Eye className="mr-1 size-4" />
            Vista previa
          </Button>
          <Button size="sm" variant="outline" onClick={() => setDialog('audience')}>
            <Users className="mr-1 size-4" />A quién llega
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!canEdit || sendTest.isPending}
            onClick={() => void onTest()}
          >
            {sendTest.isPending ? (
              <Loader2 className="mr-1 size-4 animate-spin" />
            ) : (
              <Mail className="mr-1 size-4" />
            )}
            Enviarme una prueba
          </Button>
          <Button
            size="sm"
            disabled={!canEdit || sendNow.isPending}
            onClick={() => void onSendNow()}
          >
            {sendNow.isPending ? (
              <Loader2 className="mr-1 size-4 animate-spin" />
            ) : (
              <Send className="mr-1 size-4" />
            )}
            Enviar ahora
          </Button>
        </div>
        {month && (
          <p className="text-xs text-muted-foreground">
            «Enviar ahora» siempre envía el del mes pasado; este mes se envía el día 2 del que
            viene.
          </p>
        )}

        {digest.data && digest.data.runs.length > 0 && <DigestRuns runs={digest.data.runs} />}
        <p className="text-xs text-muted-foreground">
          Cada correo queda también en{' '}
          <Link href="/admin/email-log" className="text-primary hover:underline">
            Correos enviados
          </Link>{' '}
          (tipo «Resumen mensual de novedades»).
        </p>
      </CardContent>

      {dialog === 'preview' && <PreviewDialog month={month} onClose={() => setDialog(null)} />}
      {dialog === 'audience' && <AudienceDialog month={month} onClose={() => setDialog(null)} />}
    </Card>
  );
}

const RUN_STATUS: Record<ProductUpdatesDigestRunDto['status'], string> = {
  running: 'Enviando',
  done: 'Terminado',
  failed: 'Falló',
};

function DigestRuns({ runs }: { runs: ProductUpdatesDigestRunDto[] }) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">Envíos</p>
      <ul className="divide-y rounded-md border">
        {runs.map((r) => {
          const fuera = excludedSummary(r.excluded);
          return (
            <li key={r.id} className="space-y-1 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.monthLabel}</span>
                <Badge
                  variant={
                    r.status === 'failed'
                      ? 'destructive'
                      : r.status === 'done'
                        ? 'secondary'
                        : 'outline'
                  }
                >
                  {RUN_STATUS[r.status]}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {madridDateTime(r.startedAt)} ·{' '}
                  {r.trigger === 'auto'
                    ? 'Automático'
                    : `A mano${r.superAdminName ? ` (${r.superAdminName})` : ''}`}
                </span>
              </div>
              {r.updates > 0 && r.recipients === 0 && r.status === 'done' ? (
                <p className="text-xs text-muted-foreground">
                  No quedaba nadie pendiente: ya lo tenían o quedan fuera.
                </p>
              ) : r.updates === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Sin novedades ese mes: no se envió nada.
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Les tocaba a {users(r.recipients)} · enviados {formatCount(r.sent)}
                  {r.skipped ? ` · omitidos ${formatCount(r.skipped)}` : ''}
                  {r.failed ? ` · sin encolar ${formatCount(r.failed)}` : ''}
                  {r.delivery.delivered ? ` · entregados ${formatCount(r.delivery.delivered)}` : ''}
                  {r.delivery.bounced ? ` · rebotes ${formatCount(r.delivery.bounced)}` : ''}
                  {r.delivery.failed ? ` · fallidos ${formatCount(r.delivery.failed)}` : ''}
                  {r.delivery.complained ? ` · spam ${formatCount(r.delivery.complained)}` : ''}
                </p>
              )}
              {fuera && <p className="text-xs text-muted-foreground">Fuera: {fuera}</p>}
              {r.error && <p className="text-xs text-destructive">Error: {r.error}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PreviewDialog({ month, onClose }: { month: string; onClose: () => void }) {
  const preview = useProductUpdatesDigestPreview(month, true);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            Vista previa del resumen{preview.data ? ` de ${preview.data.monthLabel}` : ''}
          </DialogTitle>
        </DialogHeader>
        {preview.isError ? (
          <AdminError onRetry={() => void preview.refetch()} />
        ) : !preview.data ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : preview.data.updates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No hay novedades publicadas en {preview.data.monthLabel}: ese mes no se envía nada.
          </p>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Lleva todas las novedades del mes; cada usuario recibe solo las de su plan y su rol.
            </p>
            <ul className="space-y-1 text-sm">
              {preview.data.updates.map((u) => (
                <li key={u.id}>
                  {u.title}
                  {(u.targetPlans.length > 0 || u.targetRoles.length > 0) && (
                    <span className="text-xs text-muted-foreground">
                      {' '}
                      — solo{' '}
                      {[
                        u.targetPlans.length ? `plan ${u.targetPlans.join(', ')}` : null,
                        u.targetRoles.length
                          ? u.targetRoles
                              .map((r) => PRODUCT_UPDATE_ROLE_LABELS[r].toLowerCase())
                              .join(', ')
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            <div className="overflow-hidden rounded-md border">
              <div className="border-b bg-muted/40 px-3 py-2 text-sm">
                <span className="text-muted-foreground">Asunto: </span>
                {preview.data.subject}
              </div>
              <iframe
                title="Vista previa del resumen"
                sandbox=""
                srcDoc={preview.data.html}
                className="h-[460px] w-full bg-white"
              />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function AudienceDialog({ month, onClose }: { month: string; onClose: () => void }) {
  const audience = useProductUpdatesDigestAudience(month, true);
  const [reason, setReason] = useState<ProductUpdatesDigestReason | 'all'>('all');
  const d = audience.data;
  const rows = useMemo(
    () => (d?.excludedRows ?? []).filter((r) => reason === 'all' || r.reason === reason),
    [d, reason],
  );
  const reasons = d
    ? PRODUCT_UPDATES_DIGEST_REASONS.filter((r) => r !== 'already_sent' && (d.excluded[r] ?? 0) > 0)
    : [];

  const [downloading, setDownloading] = useState(false);
  // El CSV sale completo del servidor (la lista enseña como mucho 1.000).
  async function exportCsv() {
    if (!d) return;
    setDownloading(true);
    try {
      const blob = await adminApiFetchBlob(
        `/admin/product-updates/digest/audience/csv?month=${encodeURIComponent(d.month)}`,
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `resumen-novedades-${d.month}-fuera.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('No se pudo descargar el CSV.');
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>A quién llega el resumen{d ? ` de ${d.monthLabel}` : ''}</DialogTitle>
        </DialogHeader>
        {audience.isError ? (
          <AdminError onRetry={() => void audience.refetch()} />
        ) : !d ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : (
          <div className="space-y-4">
            {d.updates === 0 && (
              <p className="text-sm text-muted-foreground">
                No hay novedades publicadas en {d.monthLabel}: no se enviará a nadie.
              </p>
            )}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <Stat label="Lo recibirían ahora" value={d.willReceive} />
              <Stat label="Ya lo recibieron" value={d.alreadySent} />
              <Stat label="Quedan fuera" value={d.excludedTotal} />
            </div>
            {reasons.length > 0 && (
              <ul className="space-y-1 text-sm">
                {reasons.map((r) => (
                  <li key={r} className="flex justify-between gap-2">
                    <span className="text-muted-foreground">
                      {PRODUCT_UPDATES_DIGEST_REASON_LABELS[r]}
                    </span>
                    <span className="tabular-nums">{formatCount(d.excluded[r] ?? 0)}</span>
                  </li>
                ))}
              </ul>
            )}
            {d.excludedRows.length > 0 && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={reason}
                    onValueChange={(v) => setReason(v as ProductUpdatesDigestReason | 'all')}
                  >
                    <SelectTrigger className="w-full sm:w-72" aria-label="Motivo">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Todos los motivos</SelectItem>
                      {reasons.map((r) => (
                        <SelectItem key={r} value={r}>
                          {PRODUCT_UPDATES_DIGEST_REASON_LABELS[r]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button size="sm" variant="outline" onClick={exportCsv} disabled={downloading}>
                    {downloading ? (
                      <Loader2 className="mr-1 size-4 animate-spin" />
                    ) : (
                      <Download className="mr-1 size-4" />
                    )}
                    CSV
                  </Button>
                </div>
                {d.excludedTotal > d.excludedRows.length && (
                  <p className="text-xs text-muted-foreground">
                    Se enseñan los primeros {formatCount(d.excludedRows.length)} de{' '}
                    {formatCount(d.excludedTotal)}; el CSV los lleva todos.
                  </p>
                )}
                <ul className="max-h-80 divide-y overflow-y-auto rounded-md border text-sm">
                  {rows.map((r) => (
                    <li key={`${r.userId}-${r.reason}`} className="space-y-0.5 px-3 py-2">
                      <p className="break-all">
                        {r.email}
                        {r.fullName ? (
                          <span className="text-muted-foreground"> · {r.fullName}</span>
                        ) : null}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        <Link href={`/admin/tenants/${r.tenantId}`} className="hover:underline">
                          {r.tenantName}
                        </Link>{' '}
                        · {PRODUCT_UPDATES_DIGEST_REASON_LABELS[r.reason]}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums">{formatCount(value)}</p>
    </div>
  );
}
