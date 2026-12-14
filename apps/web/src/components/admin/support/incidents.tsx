'use client';

import { SERVICE_STATUS_LABELS, type AdminSupportIncidentDto } from '@storageos/shared';
import { Siren } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { useSupportIncidents, useTicketTool } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

/** Incidencias con tickets enlazados: se les responde a todos a la vez. */
export function SupportIncidents() {
  const incidents = useSupportIncidents();
  const [replying, setReplying] = useState<AdminSupportIncidentDto | null>(null);
  const rows = (incidents.data ?? []).filter((i) => i.openTickets > 0);
  if (rows.length === 0) return null;
  return (
    <div className="space-y-2">
      {rows.map((i) => (
        <div
          key={i.id}
          className="flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm dark:border-amber-900 dark:bg-amber-950"
        >
          <Siren className="size-4 text-amber-600" aria-hidden />
          <span className="font-medium">
            {SERVICE_STATUS_LABELS[i.status as keyof typeof SERVICE_STATUS_LABELS] ?? i.status}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {i.message ?? 'Sin mensaje'}
            {i.resolvedAt ? ' (resuelta)' : ''}
          </span>
          <Button size="sm" variant="outline" onClick={() => setReplying(i)}>
            Responder a {i.openTickets} {i.openTickets === 1 ? 'ticket' : 'tickets'}
          </Button>
        </div>
      ))}
      {replying && <ReplyAll incident={replying} onClose={() => setReplying(null)} />}
    </div>
  );
}

function ReplyAll({
  incident,
  onClose,
}: {
  incident: AdminSupportIncidentDto;
  onClose: () => void;
}) {
  const tool = useTicketTool();
  const [body, setBody] = useState('');
  const [resolve, setResolve] = useState(Boolean(incident.resolvedAt));

  async function send() {
    try {
      const result = await tool.mutateAsync({
        path: `incidents/${incident.id}/reply`,
        method: 'POST',
        json: { body: body.trim(), resolve },
      });
      toast.success(
        `Enviado a ${result?.sent ?? 0}${result?.failed ? `, ${result.failed} con error` : ''}.`,
      );
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            Responder a {incident.openTickets} {incident.openTickets === 1 ? 'ticket' : 'tickets'}
          </DialogTitle>
        </DialogHeader>
        <Textarea
          rows={7}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          aria-label="Mensaje para todos"
          placeholder="El mismo mensaje llega a cada negocio por correo y en su panel."
          className="text-base sm:text-sm"
        />
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={resolve} onCheckedChange={(v) => setResolve(v === true)} />
          Darlos por resueltos
        </label>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={body.trim().length < 2 || tool.isPending} onClick={() => void send()}>
            Enviar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
