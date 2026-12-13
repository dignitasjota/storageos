'use client';

import {
  formatSpainDateTime,
  MAINTENANCE_DEFAULT_ANNOUNCE_HOURS,
  MAINTENANCE_PHASE_LABELS,
  maintenanceWindowText,
  MaintenanceSchema,
  type AdminMaintenanceDto,
} from '@storageos/shared';
import { useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { DateTimeSelect } from '@/components/date-time-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useMaintenanceAction, useSaveMaintenance } from '@/lib/admin/service-status';
import { ApiError } from '@/lib/auth/api';

const ANNOUNCE_OPTIONS = [
  { hours: 0, label: 'Solo mientras dure' },
  { hours: 24, label: '1 día antes' },
  { hours: MAINTENANCE_DEFAULT_ANNOUNCE_HOURS, label: '2 días antes' },
  { hours: 72, label: '3 días antes' },
  { hours: 168, label: '1 semana antes' },
];

const errorText = (err: unknown) =>
  err instanceof ApiError ? err.body.message : 'No se ha podido guardar.';

export function MaintenanceCard({
  maintenances,
  canEdit,
  audience,
}: {
  maintenances: AdminMaintenanceDto[];
  canEdit: boolean;
  audience: string;
}) {
  const [editing, setEditing] = useState<AdminMaintenanceDto | 'new' | null>(null);
  const action = useMaintenanceAction();
  const confirm = useConfirm();

  async function run(m: AdminMaintenanceDto, what: 'finish' | 'cancel') {
    const accepted = await confirm({
      title: what === 'finish' ? '¿Dar por terminado ya?' : '¿Cancelar este mantenimiento?',
      description: 'Los avisos se retiran al momento.',
      confirmLabel: what === 'finish' ? 'Dar por terminado' : 'Cancelar el mantenimiento',
      destructive: what === 'cancel',
    });
    if (!accepted) return;
    action.mutate(
      { id: m.id, action: what },
      {
        onSuccess: () =>
          toast.success(
            what === 'finish' ? 'Mantenimiento terminado.' : 'Mantenimiento cancelado.',
          ),
        onError: (err) => toast.error(errorText(err)),
      },
    );
  }

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-base">Mantenimientos programados</CardTitle>
        <Button size="sm" variant="outline" disabled={!canEdit} onClick={() => setEditing('new')}>
          Programar
        </Button>
      </CardHeader>
      <CardContent>
        {maintenances.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No hay ninguno. Programa uno para avisar con antelación sin publicar una incidencia.
          </p>
        ) : (
          <ul className="divide-y text-sm">
            {maintenances.map((m) => {
              const open = m.phase !== 'done' && m.phase !== 'cancelled';
              return (
                <li key={m.id} className="space-y-1 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={m.phase === 'in_progress' ? 'default' : 'outline'}>
                      {MAINTENANCE_PHASE_LABELS[m.phase]}
                    </Badge>
                    <span className="text-muted-foreground">
                      {maintenanceWindowText(m.startsAt, m.endsAt)}
                      {m.phase === 'scheduled'
                        ? ` · se anuncia el ${formatSpainDateTime(m.announceFrom)}`
                        : ''}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap break-words">{m.message}</p>
                  {open && canEdit && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button size="sm" variant="outline" onClick={() => setEditing(m)}>
                        Cambiar
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={action.isPending}
                        onClick={() => void run(m, m.phase === 'in_progress' ? 'finish' : 'cancel')}
                      >
                        {m.phase === 'in_progress' ? 'Dar por terminado' : 'Cancelar'}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
      {editing && (
        <MaintenanceDialog
          maintenance={editing === 'new' ? null : editing}
          audience={audience}
          onClose={() => setEditing(null)}
        />
      )}
    </Card>
  );
}

function MaintenanceDialog({
  maintenance,
  audience,
  onClose,
}: {
  maintenance: AdminMaintenanceDto | null;
  audience: string;
  onClose: () => void;
}) {
  const save = useSaveMaintenance();
  const [message, setMessage] = useState(maintenance?.message ?? '');
  const [startsAt, setStartsAt] = useState<string | null>(maintenance?.startsAt ?? null);
  const [endsAt, setEndsAt] = useState<string | null>(maintenance?.endsAt ?? null);
  const [announceHours, setAnnounceHours] = useState(
    maintenance?.announceHours ?? MAINTENANCE_DEFAULT_ANNOUNCE_HOURS,
  );
  const started = maintenance?.phase === 'in_progress';
  const parsed = MaintenanceSchema.safeParse({
    message,
    startsAt: startsAt ?? '',
    endsAt: endsAt ?? '',
    announceHours,
  });
  const problem =
    !parsed.success && startsAt && endsAt && message.trim()
      ? parsed.error.issues[0]?.message
      : null;
  const options = ANNOUNCE_OPTIONS.some((o) => o.hours === announceHours)
    ? ANNOUNCE_OPTIONS
    : [...ANNOUNCE_OPTIONS, { hours: announceHours, label: `${announceHours} horas antes` }];

  async function submit() {
    if (!parsed.success) return;
    try {
      await save.mutateAsync({
        ...(maintenance ? { id: maintenance.id } : {}),
        input: parsed.data,
      });
      toast.success('Mantenimiento guardado.');
      onClose();
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {maintenance ? 'Cambiar el mantenimiento' : 'Programar un mantenimiento'}
          </DialogTitle>
          <DialogDescription>
            Lo verán {audience} en un banner antes y mientras dure, y saldrá en la página pública de
            estado. No envía correos.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="mnt-msg">Qué se va a hacer</Label>
          <Textarea
            id="mnt-msg"
            rows={2}
            maxLength={300}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Actualizamos la base de datos. El panel no estará disponible unos minutos."
          />
        </div>
        <div className="space-y-1.5">
          <Label>Empieza</Label>
          {started ? (
            <p className="text-sm text-muted-foreground">
              Empezó el {formatSpainDateTime(maintenance.startsAt)}
            </p>
          ) : (
            <DateTimeSelect value={startsAt} onChange={setStartsAt} labelSuffix="de inicio" />
          )}
        </div>
        <div className="space-y-1.5">
          <Label>Termina</Label>
          <DateTimeSelect value={endsAt} onChange={setEndsAt} labelSuffix="de fin" />
        </div>
        {!started && (
          <div className="space-y-1.5">
            <Label htmlFor="mnt-announce">Anunciarlo</Label>
            <select
              id="mnt-announce"
              className="h-10 w-full rounded-md border bg-background px-3 text-base sm:text-sm"
              value={announceHours}
              onChange={(e) => setAnnounceHours(Number(e.target.value))}
            >
              {options.map((o) => (
                <option key={o.hours} value={o.hours}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
        )}
        {problem && <p className="text-sm text-destructive">{problem}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button disabled={!parsed.success || save.isPending} onClick={() => void submit()}>
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
