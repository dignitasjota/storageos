'use client';

import {
  SERVICE_STATUS_LABELS,
  type SupportCannedResponseDto,
  type SupportTicketDto,
} from '@storageos/shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { TICKET_STATUS_LABELS } from '@/components/admin/support-ticket-list';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  sendTicketPresence,
  useAdminSupportTickets,
  useAdminTicketContext,
  useSupportCannedResponses,
  useSupportIncidents,
  useTicketTool,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

const STATE_LABELS: Record<string, string> = {
  trial: 'En prueba',
  active: 'Al día',
  past_due: 'Pago pendiente',
  read_only: 'Solo lectura',
  suspended: 'Suspendido',
  cancelled: 'De baja',
};

const errorText = (err: unknown) =>
  err instanceof ApiError ? err.body.message : 'No se pudo completar.';

/** Quién es el negocio y quién escribe, sin salir del ticket. */
export function TicketTenantContext({ ticketId }: { ticketId: string }) {
  const context = useAdminTicketContext(ticketId);
  const data = context.data;
  if (!data) return null;
  const { tenant, requester, previous } = data;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">El negocio</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p>
          <Link href={`/admin/tenants/${tenant.id}`} className="font-medium hover:underline">
            {tenant.name}
          </Link>{' '}
          · {STATE_LABELS[tenant.state] ?? tenant.state}
          {tenant.planName && ` · plan ${tenant.planName}`}
          {tenant.mrr !== null && ` · ${tenant.mrr.toLocaleString('es-ES')} €/mes`}
          {tenant.healthScore !== null && ` · salud ${tenant.healthScore}/100`}
        </p>
        {requester && (
          <p className="break-words text-muted-foreground">
            Escribe {requester.name} ({requester.role}), {requester.email}
            {requester.lastLoginAt &&
              ` · último acceso ${new Date(requester.lastLoginAt).toLocaleDateString('es-ES')}`}
          </p>
        )}
        {previous.length > 0 && (
          <div>
            <p className="text-xs font-medium text-muted-foreground">Tickets anteriores</p>
            <ul className="space-y-0.5">
              {previous.map((p) => (
                <li key={p.id}>
                  <Link href={`/admin/support/${p.id}`} className="hover:underline">
                    {p.subject}
                  </Link>{' '}
                  <span className="text-xs text-muted-foreground">
                    {TICKET_STATUS_LABELS[p.status as keyof typeof TICKET_STATUS_LABELS]?.label} ·{' '}
                    {new Date(p.createdAt).toLocaleDateString('es-ES')}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** «Ana está respondiendo»: avisa mientras hay algo escrito. */
export function useTicketPresence(ticketId: string, typing: boolean): string[] {
  const [others, setOthers] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    const beat = () =>
      sendTicketPresence(ticketId, typing)
        .then((r) => alive && setOthers(r.others))
        .catch(() => undefined);
    void beat();
    const timer = setInterval(beat, 10_000);
    return () => {
      alive = false;
      clearInterval(timer);
      if (typing) void sendTicketPresence(ticketId, false).catch(() => undefined);
    };
  }, [ticketId, typing]);
  return others;
}

/** Respuestas guardadas con buscador, por temas; las más usadas primero. */
export function CannedPicker({ onPick }: { onPick: (r: SupportCannedResponseDto) => void }) {
  const canned = useSupportCannedResponses();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = (canned.data ?? []).filter((r) => {
    const text = `${r.title} ${r.theme ?? ''} ${r.body}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        Respuestas guardadas
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Insertar una respuesta guardada</DialogTitle>
            <DialogDescription>
              <Link href="/admin/support/canned" className="hover:underline">
                Gestionar respuestas
              </Link>
            </DialogDescription>
          </DialogHeader>
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Buscar por título, tema o texto"
            aria-label="Buscar respuestas"
            className="text-base sm:text-sm"
          />
          <ul className="max-h-[50vh] divide-y overflow-y-auto">
            {rows.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  className="w-full px-1 py-2 text-left hover:bg-accent/40"
                  onClick={() => {
                    onPick(r);
                    setOpen(false);
                    setQ('');
                  }}
                >
                  <span className="text-sm font-medium">{r.title}</span>
                  {r.theme && <span className="ml-2 text-xs text-muted-foreground">{r.theme}</span>}
                  <span className="line-clamp-2 block text-xs text-muted-foreground">{r.body}</span>
                </button>
              </li>
            ))}
            {rows.length === 0 && (
              <li className="py-6 text-center text-sm text-muted-foreground">
                No hay respuestas que coincidan.
              </li>
            )}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Posponer, unir con otro ticket y enlazar con una incidencia. */
export function TicketActions({ ticket }: { ticket: SupportTicketDto }) {
  const tool = useTicketTool();
  const incidents = useSupportIncidents();
  const [merging, setMerging] = useState(false);
  const snoozed = ticket.snoozedUntil && new Date(ticket.snoozedUntil) > new Date();

  async function run(path: string, method: 'POST' | 'PUT', json: unknown, ok: string) {
    try {
      await tool.mutateAsync({ path: `${ticket.id}/${path}`, method, json });
      toast.success(ok);
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  /** A las 9:00 (hora de este equipo) dentro de `days` días. */
  const inDays = (days: number) => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    date.setHours(9, 0, 0, 0);
    return date.toISOString();
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {ticket.status !== 'closed' &&
        (snoozed ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void run('snooze', 'POST', { until: null }, 'Vuelve a la bandeja.')}
          >
            Quitar el aplazamiento
          </Button>
        ) : (
          <Select
            value=""
            onValueChange={(v) =>
              void run('snooze', 'POST', { until: inDays(Number(v)) }, 'Ticket pospuesto.')
            }
          >
            <SelectTrigger className="h-8 w-[140px] text-xs" aria-label="Posponer">
              <SelectValue placeholder="Posponer…" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="1">Hasta mañana</SelectItem>
              <SelectItem value="3">3 días</SelectItem>
              <SelectItem value="7">1 semana</SelectItem>
            </SelectContent>
          </Select>
        ))}
      {!ticket.mergedIntoId && (
        <Button size="sm" variant="outline" onClick={() => setMerging(true)}>
          Unir con otro
        </Button>
      )}
      {(incidents.data ?? []).length > 0 && (
        <Select
          value={ticket.incidentId ?? 'none'}
          onValueChange={(v) =>
            void run(
              'incident',
              'PUT',
              { incidentId: v === 'none' ? null : v },
              v === 'none' ? 'Sin incidencia.' : 'Enlazado con la incidencia.',
            )
          }
        >
          <SelectTrigger className="h-8 w-[220px] text-xs" aria-label="Incidencia">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Sin incidencia</SelectItem>
            {(incidents.data ?? []).map((i) => (
              <SelectItem key={i.id} value={i.id}>
                {new Date(i.startedAt).toLocaleDateString('es-ES')} ·{' '}
                {i.message?.slice(0, 40) ??
                  SERVICE_STATUS_LABELS[i.status as keyof typeof SERVICE_STATUS_LABELS]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {merging && <MergeDialog ticket={ticket} onClose={() => setMerging(false)} />}
    </div>
  );
}

function MergeDialog({ ticket, onClose }: { ticket: SupportTicketDto; onClose: () => void }) {
  const tool = useTicketTool();
  const list = useAdminSupportTickets({ tenantId: ticket.tenantId });
  const rows = (list.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (t) => t.id !== ticket.id && !t.mergedIntoId,
  );

  async function merge(intoId: string) {
    try {
      await tool.mutateAsync({ path: `${ticket.id}/merge`, method: 'POST', json: { intoId } });
      toast.success('Tickets unidos.');
      onClose();
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Unir con otro ticket</DialogTitle>
          <DialogDescription>
            Los mensajes de este pasan al que elijas y este queda cerrado. No se puede deshacer.
          </DialogDescription>
        </DialogHeader>
        <ul className="max-h-[50vh] divide-y overflow-y-auto">
          {rows.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-2 py-2">
              <span className="min-w-0 truncate text-sm">
                {t.subject}{' '}
                <span className="text-xs text-muted-foreground">
                  {TICKET_STATUS_LABELS[t.status].label}
                </span>
              </span>
              <Button size="sm" disabled={tool.isPending} onClick={() => void merge(t.id)}>
                Unir aquí
              </Button>
            </li>
          ))}
          {rows.length === 0 && (
            <li className="py-6 text-center text-sm text-muted-foreground">
              Este negocio no tiene otro ticket.
            </li>
          )}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
