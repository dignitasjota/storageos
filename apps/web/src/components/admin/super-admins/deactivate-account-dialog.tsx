'use client';

import { useState } from 'react';
import { toast } from 'sonner';

import type { SuperAdminHandoverDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { useSetSuperAdminActive, useSuperAdminHandover } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** Lo que se puede pasar a otra persona. */
function movable(h: SuperAdminHandoverDto): string[] {
  return [
    h.tickets && count(h.tickets, 'ticket de soporte abierto', 'tickets de soporte abiertos'),
    h.tenantFollowups &&
      count(h.tenantFollowups, 'seguimiento de un cliente', 'seguimientos de clientes'),
    h.leads && count(h.leads, 'lead', 'leads'),
    h.leadFollowups && count(h.leadFollowups, 'seguimiento de un lead', 'seguimientos de leads'),
    h.contactMessages && count(h.contactMessages, 'mensaje de la web', 'mensajes de la web'),
    h.seoTasks && count(h.seoTasks, 'tarea de SEO', 'tareas de SEO'),
    h.appointments && count(h.appointments, 'cita por celebrar', 'citas por celebrar'),
    h.salesProspects && count(h.salesProspects, 'prospecto', 'prospectos'),
    h.salesClients && count(h.salesClients, 'cliente en su cartera', 'clientes en su cartera'),
  ].filter((t): t is string => !!t);
}

/** Lo que sigue su curso aunque la cuenta se desactive. */
function stays(h: SuperAdminHandoverDto): string[] {
  return [
    h.pendingApprovals &&
      `${count(h.pendingApprovals, 'petición de aprobación suya sigue', 'peticiones de aprobación suyas siguen')} pendiente: apruébalas o recházalas en «Hoy».`,
    h.scheduledAnnouncements &&
      `${count(h.scheduledAnnouncements, 'anuncio que programó se enviará', 'anuncios que programó se enviarán')} igualmente.`,
    h.scheduledTenantActions &&
      `${count(h.scheduledTenantActions, 'baja o anonimización que programó se aplicará', 'bajas o anonimizaciones que programó se aplicarán')} igualmente.`,
  ].filter((t): t is string => !!t);
}

/**
 * Desactivar una cuenta: enseña lo que tiene a su nombre, pregunta a quién
 * pasarlo y avisa si su email sigue en las alertas.
 */
export function DeactivateAccountDialog({
  account,
  onClose,
  onDone,
}: {
  account: { id: string; fullName: string; email: string };
  onClose: () => void;
  onDone?: () => void;
}) {
  const handover = useSuperAdminHandover(account.id);
  const setActive = useSetSuperAdminActive();
  const [successor, setSuccessor] = useState('');
  const [removeFromAlerts, setRemoveFromAlerts] = useState(true);
  const h = handover.data;
  const toMove = h ? movable(h) : [];
  const toStay = h ? stays(h) : [];
  const sales = !!h && h.salesProspects + h.salesClients + h.appointments > 0;

  async function submit() {
    try {
      await setActive.mutateAsync({
        id: account.id,
        isActive: false,
        handoverToId: successor || null,
        ...(h?.inAlertEmails ? { removeFromAlerts } : {}),
      });
      toast.success('Cuenta desactivada.');
      onDone?.();
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido desactivar.');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Desactivar a {account.fullName}</DialogTitle>
          <DialogDescription>
            No podrá entrar y se cierran sus sesiones, también las de soporte que tenga abiertas.
          </DialogDescription>
        </DialogHeader>
        {handover.isError ? (
          <AdminError
            message="No se ha podido comprobar qué tiene a su nombre."
            onRetry={() => void handover.refetch()}
          />
        ) : !h ? (
          <Skeleton className="h-24" />
        ) : (
          <div className="space-y-3 text-sm">
            {toMove.length === 0 ? (
              <p className="text-muted-foreground">No tiene trabajo pendiente a su nombre.</p>
            ) : (
              <>
                <div>
                  <p className="font-medium">Tiene a su nombre:</p>
                  <ul className="list-disc pl-5">
                    {toMove.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="successor">¿A quién se lo pasas?</Label>
                  <select
                    id="successor"
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                    value={successor}
                    onChange={(e) => setSuccessor(e.target.value)}
                  >
                    <option value="">A nadie: queda sin asignar</option>
                    {h.candidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.fullName}
                      </option>
                    ))}
                  </select>
                  {sales && !successor && (
                    <p className="text-xs text-muted-foreground">
                      La cartera quedará pendiente en «Equipo comercial» y los recordatorios de sus
                      citas llegarán a la dirección.
                    </p>
                  )}
                  {sales && successor && (
                    <p className="text-xs text-muted-foreground">
                      Las comisiones de los cobros a partir de hoy serán de quien reciba la cartera.
                    </p>
                  )}
                </div>
              </>
            )}
            {toStay.map((line) => (
              <p key={line} className="text-muted-foreground">
                {line}
              </p>
            ))}
            {h.inAlertEmails && (
              <label className="flex items-start gap-2 rounded-md border border-amber-500/50 p-3">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={removeFromAlerts}
                  onChange={(e) => setRemoveFromAlerts(e.target.checked)}
                />
                <span>
                  <strong>{account.email}</strong> está en «Alertas al admin» y seguiría recibiendo
                  los avisos y las cifras del negocio. Quitarlo de la lista.
                </span>
              </label>
            )}
            <p className="text-xs text-muted-foreground">
              Si estaba en el chat de avisos de Telegram o Slack, quítalo allí a mano.
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="destructive" disabled={!h || setActive.isPending} onClick={submit}>
            Desactivar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
