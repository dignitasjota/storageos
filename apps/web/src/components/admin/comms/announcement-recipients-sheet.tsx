'use client';

import {
  ANNOUNCEMENT_RECIPIENT_FILTER_LABELS,
  ANNOUNCEMENT_RECIPIENT_FILTERS,
  announcementRecipientStateLabel,
  formatSpainDateTime,
  type AnnouncementRecipientDto,
  type AnnouncementRecipientFilter,
  type PlatformAnnouncementDto,
} from '@storageos/shared';
import { Download, ExternalLink, Loader2, Play, Search } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { adminApiFetchBlob } from '@/lib/admin/api';
import { useAnnouncementAction, useAnnouncementRecipients } from '@/lib/admin/comms-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { plural } from '@/lib/format';

const STATE_VARIANT: Record<string, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  Entregado: 'default',
  Enviado: 'secondary',
  'En cola': 'outline',
  Fallido: 'destructive',
  Rebotado: 'destructive',
  'Falló al entregarse': 'destructive',
  'Marcó spam': 'destructive',
};

function detailOf(r: AnnouncementRecipientDto): string | null {
  // El error del último intento (los motivos de «no enviado» ya están en el estado).
  if (r.reason && r.reason !== 'opted_out' && r.reason !== 'blocked') return r.reason;
  return null;
}

/**
 * Destinatarios de un anuncio enviado: a quién se envió y qué pasó con cada
 * uno (en cola, enviado, entregado, rebotado, spam, fallido, de baja,
 * bloqueado), con su correo en «Correos enviados», filtros, búsqueda, CSV y
 * «Reanudar» para los pendientes cuyo correo no ha salido.
 */
export function AnnouncementRecipientsSheet({
  announcement,
  onOpenChange,
}: {
  announcement: PlatformAnnouncementDto | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [filter, setFilter] = useState<AnnouncementRecipientFilter>('all');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [downloading, setDownloading] = useState(false);
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const action = useAnnouncementAction();
  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    setFilter('all');
    setSearch('');
  }, [announcement?.id]);
  const id = announcement?.id ?? null;
  const list = useAnnouncementRecipients(id, { filter, search: debounced });
  const counts = list.data?.pages[0]?.counts;
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];

  async function onResume() {
    if (!announcement) return;
    const ok = await confirm({
      title: '¿Reanudar el envío?',
      description: `Vuelve a poner en la cola a quien sigue pendiente (${counts?.pending ?? 0}) y cuyo correo no ha salido. A quien ya lo recibió no se le envía otra vez.`,
    });
    if (!ok) return;
    try {
      const res = (await action.mutateAsync({ id: announcement.id, action: 'resume' })) as {
        recipients: number;
      } | null;
      toast.success(
        `Reanudado: ${plural(res?.recipients ?? 0, 'correo', 'correos')} de nuevo en la cola.`,
      );
      void list.refetch();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo reanudar.');
    }
  }

  async function onCsv() {
    if (!id) return;
    setDownloading(true);
    try {
      const qs = new URLSearchParams();
      if (filter !== 'all') qs.set('filter', filter);
      if (debounced.trim()) qs.set('search', debounced.trim());
      const blob = await adminApiFetchBlob(
        `/admin/announcements/${id}/recipients/csv${qs.toString() ? `?${qs}` : ''}`,
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'destinatarios-anuncio.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('No se pudo descargar el CSV.');
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Sheet open={!!announcement} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle className="pr-6">Destinatarios</SheetTitle>
          <SheetDescription className="break-words">{announcement?.subject}</SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrar por estado">
            {ANNOUNCEMENT_RECIPIENT_FILTERS.map((f) => {
              const n = counts?.[f] ?? 0;
              if (f !== 'all' && n === 0 && filter !== f) return null;
              return (
                <button
                  key={f}
                  type="button"
                  aria-pressed={filter === f}
                  onClick={() => setFilter(f)}
                  className={`min-h-8 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    filter === f
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'bg-background hover:bg-muted'
                  }`}
                >
                  {ANNOUNCEMENT_RECIPIENT_FILTER_LABELS[f]} ({n})
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                className="pl-8"
                placeholder="Buscar por tenant, nombre o email"
                aria-label="Buscar destinatarios"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-9"
                disabled={downloading}
                onClick={() => void onCsv()}
              >
                {downloading ? (
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                ) : (
                  <Download className="mr-1.5 size-3.5" />
                )}
                CSV
              </Button>
              {canEdit && (counts?.pending ?? 0) > 0 && (
                <Button
                  size="sm"
                  className="h-9"
                  disabled={action.isPending}
                  onClick={() => void onResume()}
                >
                  <Play className="mr-1.5 size-3.5" /> Reanudar
                </Button>
              )}
            </div>
          </div>
          {(counts?.pending ?? 0) > 0 && (
            <p className="text-xs text-muted-foreground">
              {plural(counts?.pending ?? 0, 'correo sigue', 'correos siguen')} en la cola. Si no
              avanzan (la cola se vació o el worker estuvo parado), «Reanudar» los vuelve a poner
              sin repetir a nadie.
            </p>
          )}

          {list.isLoading ? (
            <div className="flex h-40 items-center justify-center">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : list.isError && rows.length === 0 ? (
            <AdminError
              message="No se pudieron cargar los destinatarios."
              onRetry={() => void list.refetch()}
            />
          ) : rows.length === 0 ? (
            <p className="rounded-md border px-4 py-8 text-center text-sm text-muted-foreground">
              {announcement?.tracked
                ? 'Nadie con estos filtros.'
                : 'Este anuncio es anterior al registro de destinatarios: míralo en «Correos enviados».'}
            </p>
          ) : (
            <ul className="divide-y rounded-md border">
              {rows.map((r) => {
                const state = announcementRecipientStateLabel(r);
                const detail = detailOf(r);
                return (
                  <li key={r.id} className="space-y-1 px-3 py-2.5 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium">{r.tenantName}</span>
                      <Badge variant={STATE_VARIANT[state] ?? 'outline'}>{state}</Badge>
                    </div>
                    <p className="break-all text-xs text-muted-foreground">
                      {r.email}
                      {r.fullName ? ` · ${r.fullName}` : ''}
                      {r.sentAt ? ` · ${formatSpainDateTime(r.sentAt)}` : ''}
                      {r.round > 0 ? ` · ${plural(r.round + 1, 'envío', 'envíos')}` : ''}
                    </p>
                    {detail && (
                      <p className="break-words text-xs text-amber-700 dark:text-amber-300">
                        {detail}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-3 text-xs">
                      {r.tenantId && (
                        <Link
                          href={`/admin/tenants/${r.tenantId}`}
                          className="text-primary hover:underline"
                        >
                          Ver tenant
                        </Link>
                      )}
                      {r.emailLogId && announcement && (
                        <Link
                          href={`/admin/email-log?announcementId=${announcement.id}&search=${encodeURIComponent(r.email)}`}
                          className="inline-flex items-center gap-1 text-primary hover:underline"
                        >
                          Ver el correo <ExternalLink className="size-3" aria-hidden />
                        </Link>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {list.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {list.isFetchingNextPage && <Loader2 className="mr-1.5 size-4 animate-spin" />}
                Cargar más
              </Button>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
