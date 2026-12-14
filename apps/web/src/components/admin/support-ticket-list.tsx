'use client';

import {
  supportDueLabel,
  type SupportTicketDto,
  type SupportTicketPriorityValue,
  type SupportTicketStatusValue,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { type AdminSupportFilters, useAdminSupportTickets } from '@/lib/admin/hooks';

export const TICKET_STATUS_LABELS: Record<
  SupportTicketStatusValue,
  { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }
> = {
  open: { label: 'Abierto', variant: 'destructive' },
  in_progress: { label: 'En curso', variant: 'default' },
  waiting_user: { label: 'Esperando cliente', variant: 'secondary' },
  resolved: { label: 'Resuelto', variant: 'outline' },
  closed: { label: 'Cerrado', variant: 'outline' },
};

export const TICKET_PRIORITY_LABELS: Record<SupportTicketPriorityValue, string> = {
  low: 'Baja',
  normal: 'Normal',
  high: 'Alta',
  urgent: 'Urgente',
};

/**
 * Lista de tickets de soporte paginada por cursor. La usan la bandeja global
 * `/admin/support` y la pestaña «Tickets» de la ficha del tenant.
 */
export function SupportTicketList({
  filters,
  showTenant = true,
  emptyText = 'No hay tickets que coincidan con el filtro.',
}: {
  filters: AdminSupportFilters;
  showTenant?: boolean;
  emptyText?: string;
}) {
  const router = useRouter();
  const tickets = useAdminSupportTickets(filters);

  if (tickets.isLoading) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (tickets.isError) return <AdminError onRetry={() => void tickets.refetch()} />;
  // Un ticket que ha cambiado de sitio entre dos páginas no se repite.
  const rows = [
    ...new Map((tickets.data?.pages.flatMap((p) => p.items) ?? []).map((t) => [t.id, t])).values(),
  ];
  if (rows.length === 0) {
    return (
      <div className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
        {emptyText}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-md border bg-card">
        <ul className="divide-y">
          {rows.map((t) => {
            const s = TICKET_STATUS_LABELS[t.status];
            return (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => router.push(`/admin/support/${t.id}`)}
                  className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left hover:bg-accent/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium">{t.subject}</span>
                      <Badge variant={s.variant}>{s.label}</Badge>
                      <Badge variant="outline">{TICKET_PRIORITY_LABELS[t.priority]}</Badge>
                      {t.tenantGone && <Badge variant="secondary">Negocio de baja</Badge>}
                      {t.snoozedUntil && new Date(t.snoozedUntil) > new Date() && (
                        <Badge variant="secondary">
                          Pospuesto al {new Date(t.snoozedUntil).toLocaleDateString('es-ES')}
                        </Badge>
                      )}
                      {t.dueAt && <DueBadge dueAt={t.dueAt} />}
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {showTenant ? `${t.tenantName} · ${t.tenantSlug} · ` : ''}
                      {new Date(t.createdAt).toLocaleString('es-ES')}
                      {' · '}
                      <ResponseTime ticket={t} />
                    </div>
                  </div>
                  <div className="shrink-0 text-right text-xs text-muted-foreground">
                    {t.assignedAdminName ? (
                      <span>Asignado a {t.assignedAdminName}</span>
                    ) : (
                      <span className="italic">Sin asignar</span>
                    )}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {tickets.hasNextPage && (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void tickets.fetchNextPage()}
            disabled={tickets.isFetchingNextPage}
          >
            {tickets.isFetchingNextPage && <Loader2 className="mr-2 size-4 animate-spin" />}
            Cargar más
          </Button>
        </div>
      )}
    </div>
  );
}

/** «2 h», «35 min», «3 d». */
export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / (24 * 60))} d`;
}

/** Cuánto queda (o cuánto se ha pasado) del plazo de respuesta. */
export function DueBadge({ dueAt }: { dueAt: string }) {
  const due = supportDueLabel(dueAt);
  return <Badge variant={due.late ? 'destructive' : 'outline'}>{due.text}</Badge>;
}

/** Lo que espera el negocio o, contestado, cuánto tardamos la primera vez. */
export function ResponseTime({ ticket }: { ticket: SupportTicketDto }) {
  if (ticket.openedByAdmin && !ticket.tenantReplied) {
    return <span>mensaje tuyo, el negocio no ha contestado</span>;
  }
  const late = (minutes: number) =>
    minutes > 24 * 60 ? 'font-medium text-red-600' : 'font-medium text-amber-600';
  if (ticket.waitingSince) {
    const minutes = (Date.now() - new Date(ticket.waitingSince).getTime()) / 60_000;
    return (
      <span className={late(minutes)}>el cliente espera desde hace {formatDuration(minutes)}</span>
    );
  }
  const created = new Date(ticket.createdAt).getTime();
  if (ticket.firstResponseAt) {
    const minutes = (new Date(ticket.firstResponseAt).getTime() - created) / 60_000;
    return <span>respondido en {formatDuration(minutes)}</span>;
  }
  return <span>sin respuesta</span>;
}
