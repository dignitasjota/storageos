'use client';

import { type SupportTicketPriorityValue, type SupportTicketStatusValue } from '@storageos/shared';
import { MessageSquareText } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

import {
  formatDuration,
  SupportTicketList,
  TICKET_PRIORITY_LABELS,
  TICKET_STATUS_LABELS,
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
import { useAdminAuthStore } from '@/lib/admin/auth-store';
import { useAdminSupportStats } from '@/lib/admin/hooks';

/** Filtro por quién lo lleva. */
type Assignee = 'all' | 'mine' | 'none';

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
  const adminId = useAdminAuthStore((s) => s.superAdmin?.id);
  const status = (params.get('estado') ?? undefined) as SupportTicketStatusValue | undefined;
  const priority = (params.get('prioridad') ?? undefined) as SupportTicketPriorityValue | undefined;
  const assignee = (params.get('de') ?? 'all') as Assignee;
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

  const assignedAdminId = assignee === 'mine' ? adminId : assignee === 'none' ? 'none' : undefined;

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Soporte</h1>
          <p className="text-sm text-muted-foreground">
            Tickets de todos los tenants. Primero los que toca contestar, por fecha límite.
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

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por asunto o tenant..."
          aria-label="Buscar tickets"
          className="max-w-sm"
        />
        <Select
          value={status ?? 'all'}
          onValueChange={(v) => setParam('estado', v === 'all' ? undefined : v)}
        >
          <SelectTrigger className="w-[200px]" aria-label="Estado">
            <SelectValue placeholder="Estado" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todos los estados</SelectItem>
            {(Object.keys(TICKET_STATUS_LABELS) as SupportTicketStatusValue[]).map((s) => (
              <SelectItem key={s} value={s}>
                {TICKET_STATUS_LABELS[s].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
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
        <Select value={assignee} onValueChange={(v) => setParam('de', v === 'all' ? undefined : v)}>
          <SelectTrigger className="w-[180px]" aria-label="Asignado">
            <SelectValue placeholder="Asignado" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">De cualquiera</SelectItem>
            <SelectItem value="mine">Míos</SelectItem>
            <SelectItem value="none">Sin asignar</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <SupportTicketList
        filters={{
          ...(status ? { status } : {}),
          ...(priority ? { priority } : {}),
          ...(assignedAdminId ? { assignedAdminId } : {}),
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
  );
}
