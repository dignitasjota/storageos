'use client';

import {
  PLATFORM_EMAIL_KIND_INFO,
  PLATFORM_EMAIL_KIND_NONE,
  PLATFORM_EMAIL_KINDS,
  PLATFORM_EMAIL_LOG_STATUS_LABELS,
  suggestEmailFix,
  type PlatformEmailKind,
  type PlatformEmailLogDto,
  type PlatformEmailLogStatus,
} from '@storageos/shared';
import { ChevronDown, ChevronRight, Download, Eye, Forward, Loader2, RotateCw } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { adminApiFetchBlob } from '@/lib/admin/api';
import { useEmailBody, useResendEmail } from '@/lib/admin/comms-hooks';
import { useAdminEmailLog } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const STATUS_CLASS: Record<PlatformEmailLogStatus, string> = {
  sent: 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300',
  delivered: 'bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300',
  bounced: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300',
  failed: 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300',
  suppressed: 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
};

const STATUS: Record<PlatformEmailLogStatus, { label: string; className: string }> =
  Object.fromEntries(
    (Object.keys(STATUS_CLASS) as PlatformEmailLogStatus[]).map((s) => [
      s,
      { label: PLATFORM_EMAIL_LOG_STATUS_LABELS[s], className: STATUS_CLASS[s] },
    ]),
  ) as Record<PlatformEmailLogStatus, { label: string; className: string }>;

/** Tipos ordenados por su nombre, para el desplegable. */
const KIND_OPTIONS = [...PLATFORM_EMAIL_KINDS].sort((a, b) =>
  PLATFORM_EMAIL_KIND_INFO[a].label.localeCompare(PLATFORM_EMAIL_KIND_INFO[b].label, 'es'),
);

/** Última línea del CSV cuando no caben todos (la pone el API). */
const CSV_TRUNCATED_MARK = 'Solo están los 5.000 correos más recientes';

type Period = 'all' | 'today' | '7' | '30' | 'custom';

function kindLabel(kind: string | null): string {
  if (!kind) return 'Sin tipo';
  return PLATFORM_EMAIL_KIND_INFO[kind as PlatformEmailKind]?.label ?? kind;
}

/** Hoy (o hace N días) en hora de España, como YYYY-MM-DD. */
function madridDay(daysAgo = 0): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() - daysAgo * 86_400_000));
}

function periodRange(
  period: Period,
  custom: { from?: string | undefined; to?: string | undefined },
): { from?: string; to?: string } {
  if (period === 'today') return { from: madridDay() };
  if (period === '7') return { from: madridDay(6) };
  if (period === '30') return { from: madridDay(29) };
  if (period === 'custom') {
    return {
      ...(custom.from ? { from: custom.from } : {}),
      ...(custom.to ? { to: custom.to } : {}),
    };
  }
  return {};
}

/** Historial de correos de la plataforma (todos o los de un tenant). */
export function PlatformEmailLog({
  tenantId,
  onOpenAddress,
}: {
  tenantId?: string;
  /** Abre la ficha de una dirección (al pulsar el destinatario). */
  onOpenAddress?: (email: string) => void;
}) {
  // Las alertas al administrador solo las ve el superadmin (el API ya no se las da a soporte).
  const isSuperadmin = useIsSuperadmin();
  const kindOptions = isSuperadmin ? KIND_OPTIONS : KIND_OPTIONS.filter((k) => k !== 'admin_alert');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('all');
  const [status, setStatus] = useState('all');
  const [period, setPeriod] = useState<Period>('all');
  const [customFrom, setCustomFrom] = useState<string | undefined>();
  const [customTo, setCustomTo] = useState<string | undefined>();
  const [exporting, setExporting] = useState(false);
  const [announcementId, setAnnouncementId] = useState<string | null>(null);
  // `?kind=`, `?status=` y `?announcementId=` en la dirección (p. ej. desde un anuncio recién enviado).
  useEffect(() => {
    if (tenantId) return;
    const qs = new URLSearchParams(window.location.search);
    const k = qs.get('kind');
    const st = qs.get('status');
    if (
      k &&
      (k === PLATFORM_EMAIL_KIND_NONE || (PLATFORM_EMAIL_KINDS as readonly string[]).includes(k))
    ) {
      setKind(k);
    }
    if (st && (st in STATUS || st === 'complained')) setStatus(st);
    const a = qs.get('announcementId');
    if (a && /^[0-9a-f-]{36}$/i.test(a)) setAnnouncementId(a);
    // `?search=` (p. ej. desde un enlace con una dirección) se aplica al abrir.
    const q = qs.get('search')?.trim();
    if (q) {
      setSearchInput(q);
      setSearch(q);
    }
  }, [tenantId]);
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const range = periodRange(period, { from: customFrom, to: customTo });
  const filters = {
    ...(tenantId ? { tenantId } : {}),
    ...(search ? { search } : {}),
    ...(kind !== 'all' ? { kind } : {}),
    ...(status !== 'all' ? { status } : {}),
    ...(announcementId ? { announcementId } : {}),
    ...range,
  };
  const log = useAdminEmailLog(filters);
  const rows = useMemo(() => log.data?.pages.flatMap((p) => p.items) ?? [], [log.data]);
  const retentionDays = log.data?.pages[0]?.retentionDays;

  const exportCsv = async () => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) qs.set(k, v);
    setExporting(true);
    try {
      const blob = await adminApiFetchBlob(`/admin/email-log/export?${qs}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'correos-enviados.csv';
      a.click();
      URL.revokeObjectURL(url);
      if ((await blob.text()).includes(CSV_TRUNCATED_MARK)) {
        toast.warning(
          'El CSV lleva solo los 5.000 correos más recientes. Acota las fechas o los filtros para el resto.',
        );
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido descargar el CSV.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Input
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder={
            tenantId ? 'Buscar destinatario o asunto…' : 'Buscar destinatario, asunto o tenant…'
          }
          aria-label="Buscar correos"
          className="w-full text-base sm:w-[300px] sm:text-sm"
        />
        <Select value={kind} onValueChange={setKind}>
          <SelectTrigger className="w-full sm:w-[240px]" aria-label="Tipo de correo">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todos los tipos</SelectItem>
            {kindOptions.map((k) => (
              <SelectItem key={k} value={k}>
                {PLATFORM_EMAIL_KIND_INFO[k].label}
              </SelectItem>
            ))}
            <SelectItem value={PLATFORM_EMAIL_KIND_NONE}>Sin tipo</SelectItem>
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-full sm:w-[190px]" aria-label="Estado del correo">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todos los estados</SelectItem>
            {(Object.keys(STATUS) as PlatformEmailLogStatus[]).map((s) => (
              <SelectItem key={s} value={s}>
                {STATUS[s].label}
              </SelectItem>
            ))}
            <SelectItem value="complained">Marcó spam</SelectItem>
          </SelectContent>
        </Select>
        <Select value={period} onValueChange={(v) => setPeriod(v as Period)}>
          <SelectTrigger className="w-full sm:w-[170px]" aria-label="Fechas">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Cualquier fecha</SelectItem>
            <SelectItem value="today">Hoy</SelectItem>
            <SelectItem value="7">Últimos 7 días</SelectItem>
            <SelectItem value="30">Últimos 30 días</SelectItem>
            <SelectItem value="custom">Elegir fechas…</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" disabled={exporting} onClick={() => void exportCsv()}>
          {exporting ? (
            <Loader2 className="mr-1.5 size-4 animate-spin" />
          ) : (
            <Download className="mr-1.5 size-4" />
          )}
          CSV
        </Button>
      </div>
      {period === 'custom' && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">Desde</span>
            <DateSelect value={customFrom} onChange={setCustomFrom} years={2} max={madridDay()} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">Hasta</span>
            <DateSelect value={customTo} onChange={setCustomTo} years={2} max={madridDay()} />
          </div>
          <span className="text-xs text-muted-foreground">Días en hora de España.</span>
        </div>
      )}
      {announcementId && (
        <p className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          Solo los correos de un anuncio.
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => setAnnouncementId(null)}
          >
            Ver todos
          </button>
        </p>
      )}

      {log.isLoading ? (
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      ) : log.isError ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-destructive">
            {log.error instanceof ApiError
              ? log.error.body.message
              : 'No se ha podido cargar el historial.'}
          </p>
          <Button size="sm" variant="outline" onClick={() => void log.refetch()}>
            Reintentar
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No hay correos con estos filtros.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((r) => (
            <EmailRow
              key={r.id}
              row={r}
              showTenant={!tenantId}
              {...(onOpenAddress ? { onOpenAddress } : {})}
            />
          ))}
        </ul>
      )}

      {log.hasNextPage && (
        <div className="flex justify-center">
          <Button
            variant="outline"
            onClick={() => void log.fetchNextPage()}
            disabled={log.isFetchingNextPage}
          >
            {log.isFetchingNextPage ? 'Cargando…' : 'Cargar más'}
          </Button>
        </div>
      )}
      {retentionDays !== undefined && (
        <p className="text-xs text-muted-foreground">
          Los correos se guardan {retentionDays} días. Cada correo es una fila: si la cola lo
          reintentó, lo dice dentro.
        </p>
      )}
    </div>
  );
}

export function EmailRow({
  row,
  showTenant,
  onOpenAddress,
}: {
  row: PlatformEmailLogDto;
  showTenant: boolean;
  onOpenAddress?: (email: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const resend = useResendEmail();
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const st = STATUS[row.status] ?? { label: row.status, className: '' };
  return (
    <li className="p-3 text-sm">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start gap-2 text-left"
        aria-expanded={open}
      >
        {open ? (
          <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words font-medium">{row.subject}</span>
            <Badge className={st.className} variant="outline">
              {st.label}
            </Badge>
            {row.complainedAt && (
              <Badge
                variant="outline"
                className="bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300"
              >
                Marcó spam
              </Badge>
            )}
            {row.resendOfId && <Badge variant="outline">Reenvío</Badge>}
          </div>
          <p className="break-words text-xs text-muted-foreground">
            {formatDateTime(row.createdAt)} · {kindLabel(row.kind)}
            {onOpenAddress ? '' : ` · ${row.recipient}`}
          </p>
        </div>
      </button>
      {(onOpenAddress || (showTenant && row.tenantId)) && (
        <p className="ml-6 mt-1 flex flex-wrap gap-x-2 text-xs">
          {onOpenAddress && (
            <button
              type="button"
              className="break-all text-left text-primary hover:underline"
              onClick={() => onOpenAddress(row.recipient)}
              aria-label={`Ficha de la dirección ${row.recipient}`}
            >
              {row.recipient}
            </button>
          )}
          {showTenant && row.tenantId && (
            <Link href={`/admin/tenants/${row.tenantId}`} className="hover:underline">
              {row.tenantName ?? 'Ver tenant'}
            </Link>
          )}
        </p>
      )}
      {open && (
        <div className="ml-6 mt-2 space-y-2 text-xs">
          <p className="text-muted-foreground">
            Proveedor: {row.provider ?? '—'}
            {row.deliveredAt ? ` · entregado el ${formatDateTime(row.deliveredAt)}` : ''}
            {row.attempts > 1 ? ` · ${row.attempts} intentos` : ''}
          </p>
          {row.errorMessage && <p className="text-destructive">{row.errorMessage}</p>}
          {row.complainedAt && (
            <p className="text-destructive">
              Lo marcó como spam el {formatDateTime(row.complainedAt)}: esta dirección queda dada de
              baja de las novedades y ofertas.
            </p>
          )}
          {row.hasHtml && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={() => setViewing(true)}>
                <Eye className="mr-1 size-3.5" /> Ver el correo
              </Button>
              {canEdit && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={resend.isPending}
                  onClick={async () => {
                    if (
                      !(await confirm({
                        title: `¿Reenviar este correo a ${row.recipient}?`,
                        description:
                          'Sale igual que el original (mismo remitente y dirección de respuesta) y queda como un correo nuevo.',
                      }))
                    )
                      return;
                    try {
                      const r = await resend.mutateAsync(row.id);
                      if (r.suppressed) toast.error(r.suppressed);
                      else toast.success('Correo reenviado.');
                    } catch (err) {
                      toast.error(
                        err instanceof ApiError ? err.body.message : 'No se ha podido reenviar.',
                      );
                    }
                  }}
                >
                  <RotateCw className="mr-1 size-3.5" /> Reenviar
                </Button>
              )}
              {canEdit && (
                <Button size="sm" variant="outline" onClick={() => setRedirecting(true)}>
                  <Forward className="mr-1 size-3.5" /> Reenviar a otra dirección
                </Button>
              )}
            </div>
          )}
          {redirecting && <ResendToDialog row={row} onClose={() => setRedirecting(false)} />}
          {viewing && (
            <EmailBodyDialog id={row.id} subject={row.subject} onClose={() => setViewing(false)} />
          )}
          {row.hasText ? (
            <EmailText id={row.id} />
          ) : (
            <p className="italic text-muted-foreground">
              El texto no se guarda en los correos de cuenta (llevan enlaces que dan acceso).
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/** El texto del correo, que se pide al abrir la fila (la lista no lo trae). */
function EmailText({ id }: { id: string }) {
  const body = useEmailBody(id);
  if (body.isLoading) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  if (body.isError) {
    return (
      <p className="text-destructive">
        No se ha podido cargar el texto.{' '}
        <button type="button" className="underline" onClick={() => void body.refetch()}>
          Reintentar
        </button>
      </p>
    );
  }
  return (
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-sans">
      {body.data?.text ?? ''}
    </pre>
  );
}

function EmailBodyDialog({
  id,
  subject,
  onClose,
}: {
  id: string;
  subject: string;
  onClose: () => void;
}) {
  const body = useEmailBody(id);
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="truncate">{subject}</DialogTitle>
        </DialogHeader>
        {body.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : body.isError ? (
          <p className="text-sm text-destructive">No se ha podido cargar el correo.</p>
        ) : body.data?.html ? (
          <>
            <iframe
              title="Correo enviado"
              sandbox=""
              srcDoc={body.data.html}
              className="h-[520px] w-full rounded-md border bg-white"
            />
            <p className="text-xs text-muted-foreground">
              Los enlaces personales del destinatario (baja, encuesta, informes) salen tapados.
            </p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No se guardó el HTML de este correo.</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Reenviar un correo a otra dirección (p. ej. la corregida de una errata).
 * Los comerciales no: llevan el enlace de baja de su destinatario.
 */
function ResendToDialog({ row, onClose }: { row: PlatformEmailLogDto; onClose: () => void }) {
  const resend = useResendEmail();
  const [to, setTo] = useState(() => suggestEmailFix(row.recipient) ?? '');
  const value = to.trim().toLowerCase();
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value !== row.recipient;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reenviar a otra dirección</DialogTitle>
          <DialogDescription>
            Sale igual que el original (mismo remitente y dirección de respuesta) a la dirección que
            pongas, y queda como un correo nuevo. Los correos comerciales no se reenvían a otra
            dirección: llevan el enlace de baja de su destinatario.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1">
          <Label htmlFor={`resend-to-${row.id}`}>Enviar a</Label>
          <Input
            id={`resend-to-${row.id}`}
            type="email"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            placeholder="nombre@ejemplo.com"
            className="text-base sm:text-sm"
          />
          <p className="text-xs text-muted-foreground">Original: {row.recipient}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={!valid || resend.isPending}
            onClick={async () => {
              try {
                const r = await resend.mutateAsync({ id: row.id, to: value });
                if (r.suppressed) toast.error(r.suppressed);
                else toast.success(`Correo reenviado a ${r.recipient}.`);
                onClose();
              } catch (err) {
                toast.error(
                  err instanceof ApiError ? err.body.message : 'No se ha podido reenviar.',
                );
              }
            }}
          >
            Reenviar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
