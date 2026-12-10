'use client';

import {
  ANNOUNCEMENT_EXCLUSION_LABELS,
  type AnnouncementAudienceDto,
  type AnnouncementExclusionReason,
  type AnnouncementSegment,
} from '@storageos/shared';
import { Download, Loader2, Search } from 'lucide-react';
import { useMemo, useState } from 'react';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useAnnouncementAudience } from '@/lib/admin/comms-hooks';
import { downloadCsv } from '@/lib/csv';
import { plural } from '@/lib/format';

const PAGE = 100;

type Row =
  | { kind: 'in'; tenantName: string; email: string; fullName: string | null }
  | {
      kind: 'out';
      tenantName: string;
      email: string | null;
      fullName: string | null;
      reason: AnnouncementExclusionReason;
      detail: string | null;
    };

function rowsOf(data: AnnouncementAudienceDto | undefined, tab: 'in' | 'out'): Row[] {
  if (!data) return [];
  return tab === 'in'
    ? data.recipients.map((r) => ({ kind: 'in' as const, ...r }))
    : data.excluded.map((e) => ({ kind: 'out' as const, ...e }));
}

/**
 * «Ver a quién»: la lista completa del público antes de enviar, con quien no lo
 * recibiría y por qué. Se pide al abrirlo (con miles de tenants pesa).
 */
export function AudienceDialog({
  open,
  onOpenChange,
  segment,
  commercial,
  payingOnly = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  segment: AnnouncementSegment;
  commercial: boolean;
  payingOnly?: boolean;
}) {
  const audience = useAnnouncementAudience(segment, commercial, open, payingOnly);
  const [tab, setTab] = useState<'in' | 'out'>('in');
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(PAGE);

  const rows = useMemo(() => {
    const all = rowsOf(audience.data, tab);
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter((r) =>
      [r.tenantName, r.email ?? '', r.fullName ?? ''].some((v) => v.toLowerCase().includes(q)),
    );
  }, [audience.data, tab, search]);

  const inCount = audience.data?.recipients.length ?? 0;
  const outCount = audience.data?.excluded.length ?? 0;

  function exportCsv() {
    const data = audience.data;
    if (!data) return;
    downloadCsv('publico-anuncio.csv', [
      ['Tenant', 'Nombre', 'Email', 'Lo recibe', 'Motivo'],
      ...data.recipients.map((r) => [r.tenantName, r.fullName ?? '', r.email, 'Sí', '']),
      ...data.excluded.map((e) => [
        e.tenantName,
        e.fullName ?? '',
        e.email ?? '',
        'No',
        `${ANNOUNCEMENT_EXCLUSION_LABELS[e.reason]}${e.detail ? ` (${e.detail})` : ''}`,
      ]),
    ]);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle>A quién le llegaría</DialogTitle>
          <DialogDescription>
            Con los filtros de ahora. Si lo programas, el público se vuelve a calcular a la hora de
            salir.
          </DialogDescription>
        </DialogHeader>
        {audience.isLoading ? (
          <div className="flex h-40 items-center justify-center">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : audience.isError ? (
          <AdminError
            message="No se pudo calcular el público."
            onRetry={() => void audience.refetch()}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={tab === 'in' ? 'default' : 'outline'}
                aria-pressed={tab === 'in'}
                onClick={() => {
                  setTab('in');
                  setShown(PAGE);
                }}
              >
                Lo reciben ({inCount})
              </Button>
              <Button
                size="sm"
                variant={tab === 'out' ? 'default' : 'outline'}
                aria-pressed={tab === 'out'}
                onClick={() => {
                  setTab('out');
                  setShown(PAGE);
                }}
              >
                No lo reciben ({outCount})
              </Button>
              <Button size="sm" variant="ghost" className="ml-auto" onClick={exportCsv}>
                <Download className="mr-1.5 size-3.5" /> CSV
              </Button>
            </div>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                className="pl-8"
                placeholder="Buscar por tenant, nombre o email"
                aria-label="Buscar en el público"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setShown(PAGE);
                }}
              />
            </div>
            {rows.length === 0 ? (
              <p className="rounded-md border px-4 py-8 text-center text-sm text-muted-foreground">
                {tab === 'in' ? 'Nadie de este público lo recibiría.' : 'No se queda nadie fuera.'}
              </p>
            ) : (
              <ul className="min-h-0 flex-1 divide-y overflow-y-auto rounded-md border">
                {rows.slice(0, shown).map((r, i) => (
                  <li
                    key={`${r.tenantName}-${r.email ?? ''}-${i}`}
                    className="flex flex-col gap-0.5 px-3 py-2 text-sm sm:flex-row sm:items-center sm:gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{r.tenantName}</p>
                      <p className="break-all text-xs text-muted-foreground">
                        {r.email ?? 'Todo el tenant'}
                        {r.fullName ? ` · ${r.fullName}` : ''}
                      </p>
                    </div>
                    {r.kind === 'out' && (
                      <Badge variant="outline" className="w-fit shrink-0">
                        {ANNOUNCEMENT_EXCLUSION_LABELS[r.reason]}
                        {r.detail ? ` · ${r.detail}` : ''}
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {rows.length > shown && (
              <div className="flex justify-center">
                <Button size="sm" variant="outline" onClick={() => setShown((n) => n + PAGE)}>
                  Ver más ({plural(rows.length - shown, 'queda', 'quedan')})
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
