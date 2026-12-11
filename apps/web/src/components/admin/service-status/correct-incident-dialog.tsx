'use client';

import { type ServiceIncidentDto } from '@storageos/shared';
import { useState } from 'react';
import { toast } from 'sonner';

import { DateTimeSelect } from '@/components/date-time-select';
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
import { useCorrectServiceIncident } from '@/lib/admin/service-status';
import { ApiError } from '@/lib/auth/api';

/** Corregir cuándo empezó o terminó una incidencia. */
export function CorrectIncidentDialog({
  incident,
  onClose,
}: {
  incident: ServiceIncidentDto;
  onClose: () => void;
}) {
  const correct = useCorrectServiceIncident();
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [resolvedAt, setResolvedAt] = useState<string | null>(null);

  async function save() {
    try {
      await correct.mutateAsync({
        id: incident.id,
        // Solo lo que se ha tocado: los desplegables van de media en media hora.
        input: {
          ...(startedAt ? { startedAt } : {}),
          ...(resolvedAt ? { resolvedAt } : {}),
        },
      });
      toast.success('Horas corregidas.');
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido guardar.');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Corregir las horas</DialogTitle>
          <DialogDescription>
            Cambia solo lo que esté mal. Se ve así en el historial y en la página pública.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label>Empezó</Label>
          <DateTimeSelect
            value={startedAt ?? incident.startedAt}
            onChange={setStartedAt}
            future={false}
            around
            labelSuffix="de inicio"
          />
        </div>
        {incident.resolvedAt && (
          <div className="space-y-1.5">
            <Label>Se resolvió</Label>
            <DateTimeSelect
              value={resolvedAt ?? incident.resolvedAt}
              onChange={setResolvedAt}
              future={false}
              around
              labelSuffix="de fin"
            />
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={(!startedAt && !resolvedAt) || correct.isPending}
            onClick={() => void save()}
          >
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
