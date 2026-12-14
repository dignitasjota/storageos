'use client';

import {
  ADMIN_TICKET_VIEWS,
  ADMIN_TICKET_VIEW_LABELS,
  AdminTicketViewEnum,
  supportCategoryLabel,
  type SupportTicketPriorityValue,
} from '@storageos/shared';
import { MessageSquareText } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

import { SupportIncidents } from '@/components/admin/support/incidents';
import {
  formatDuration,
  SupportTicketList,
  TICKET_PRIORITY_LABELS,
} from '@/components/admin/support-ticket-list';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAdminSupportStats, useAdminTicketViewCounts } from '@/lib/admin/hooks';

export default function AdminSupportPage() {
  // Los filtros van en la URL (no se pierden al volver de un ticket).
  return (
    <Suspense fallback={null}>
      <SupportInbox />
    </Suspense>
  );
}

function SupportInbox() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const counts = useAdminTicketViewCounts();
  const view = AdminTicketViewEnum.safeParse(params.get('vista')).data ?? 'todo';
  const priority = (params.get('prioridad') ?? undefined) as SupportTicketPriorityValue | undefined;
  const q = params.get('q') ?? '';
  const [search, setSearch] = useState(q);

  function setParam(key: string, value: string | undefined) {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    const qs = next.toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
  }

  // La búsqueda va al servidor (la lista está paginada): debounce de 300 ms.
  useEffect(() => {
    const t = setTimeout(() => {
      if (search.trim() !== q) setParam('q', search.trim() || undefined);
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Soporte</h1>
          <p className="text-sm text-muted-foreground">
            Plazos de respuesta en horas laborables (lunes a viernes, de 9 a 18).
          </p>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link href="/admin/support/canned">
            <MessageSquareText className="mr-2 size-4" />
            Respuestas guardadas
          </Link>
        </Button>
      </div>

      <SupportStats />
      <SupportIncidents />

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Vistas">
        {ADMIN_TICKET_VIEWS.map((v) => (
          <Button
            key={v}
            role="tab"
            aria-selected={view === v}
            size="sm"
            variant={view === v ? 'default' : 'outline'}
            onClick={() => setParam('vista', v === 'todo' ? undefined : v)}
          >
            {ADMIN_TICKET_VIEW_LABELS[v]}
            {counts.data && <span className="ml-1.5 opacity-70">{counts.data[v]}</span>}
          </Button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar en asunto, mensajes, negocio o persona..."
          aria-label="Buscar tickets"
          className="max-w-sm"
        />
        <Select
          value={priority ?? 'all'}
          onValueChange={(v) => setParam('prioridad', v === 'all' ? undefined : v)}
        >
          <SelectTrigger className="w-[160px]" aria-label="Prioridad">
            <SelectValue placeholder="Prioridad" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todas</SelectItem>
            {(Object.keys(TICKET_PRIORITY_LABELS) as SupportTicketPriorityValue[]).map((p) => (
              <SelectItem key={p} value={p}>
                {TICKET_PRIORITY_LABELS[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <SupportTicketList
        filters={{
          view,
          ...(priority ? { priority } : {}),
          ...(q ? { search: q } : {}),
        }}
      />
    </div>
  );
}

/** Tiempos de primera respuesta de los últimos 30 días. */
function SupportStats() {
  const stats = useAdminSupportStats(30);
  const d = stats.data;
  if (!d) return null;
  const items = [
    {
      label: 'Mediana hasta resolver',
      value: d.medianResolutionMinutes === null ? '—' : formatDuration(d.medianResolutionMinutes),
    },
    { label: 'Reabiertos (30 días)', value: String(d.reopenedTickets) },
    {
      label: 'Mediana de 1.ª respuesta (30 días)',
      value:
        d.medianFirstResponseMinutes === null ? '—' : formatDuration(d.medianFirstResponseMinutes),
    },
    {
      label: 'Respondidos en menos de 24 h',
      value: d.answeredWithinDayPct === null ? '—' : `${d.answeredWithinDayPct} %`,
    },
    { label: 'Tickets abiertos (30 días)', value: String(d.ticketsOpened) },
    {
      label: 'Valoración media',
      value: d.avgRating === null ? '—' : `${d.avgRating} de 5 (${d.ratedTickets})`,
    },
    {
      label: 'Esperando primera respuesta',
      value:
        d.awaitingFirstResponse === 0
          ? '0'
          : `${d.awaitingFirstResponse} (el más antiguo, ${formatDuration((d.oldestAwaitingHours ?? 0) * 60)})`,
      warn: d.awaitingFirstResponse > 0,
    },
  ];
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {items.map((i) => (
          <Card key={i.label}>
            <CardContent className="p-4">
              <p className="text-xs text-muted-foreground">{i.label}</p>
              <p
                className={`mt-1 text-lg font-semibold ${
                  i.warn ? 'text-amber-600 dark:text-amber-400' : ''
                }`}
              >
                {i.value}
              </p>
            </CardContent>
          </Card>
        ))}
      </div>
      {(d.byAdmin.length > 0 || d.byCategory.length > 0) && (
        <details className="rounded-md border bg-card p-3 text-sm">
          <summary className="cursor-pointer font-medium">Por persona y por tema</summary>
          <div className="mt-3 grid gap-4 md:grid-cols-2">
            <ul className="space-y-1">
              {d.byAdmin.map((a) => (
                <li key={a.adminName} className="flex justify-between gap-2">
                  <span>{a.adminName}</span>
                  <span className="text-muted-foreground">
                    {a.answered} respondidos
                    {a.medianFirstResponseMinutes !== null &&
                      ` · ${formatDuration(a.medianFirstResponseMinutes)}`}
                    {a.avgRating !== null && ` · ${a.avgRating} ★`}
                  </span>
                </li>
              ))}
            </ul>
            <ul className="space-y-1">
              {d.byCategory.map((c) => (
                <li key={c.category ?? 'none'} className="flex justify-between gap-2">
                  <span>{supportCategoryLabel(c.category) ?? 'Sin tema'}</span>
                  <span className="text-muted-foreground">
                    {c.opened}
                    {c.medianFirstResponseMinutes !== null &&
                      ` · ${formatDuration(c.medianFirstResponseMinutes)}`}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </details>
      )}
    </>
  );
}
