'use client';

import { MAINTENANCE_MINUTES } from '@storageos/shared';
import { Wrench } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { errorText, formatDate } from './format';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useEndMaintenance, useStartMaintenance, useSystemMaintenance } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';

const durationLabel = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${minutes / 60} h`);

/** Callar los avisos del sistema mientras se despliega. */
export function MaintenanceCard() {
  const maintenance = useSystemMaintenance();
  const start = useStartMaintenance();
  const end = useEndMaintenance();
  const isSuperadmin = useIsSuperadmin();
  const [minutes, setMinutes] = useState<number>(30);
  const [note, setNote] = useState('');
  const data = maintenance.data;
  if (!data) return null;
  const onError = (err: unknown) => toast.error(errorText(err, 'No se pudo.'));

  return (
    <Card className={data.active ? 'border-amber-500/60 bg-amber-500/10' : ''}>
      <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-start gap-3">
          <Wrench
            className={`mt-0.5 size-5 shrink-0 ${data.active ? 'text-amber-500' : 'text-muted-foreground'}`}
          />
          <div className="text-sm">
            <div className="font-medium">
              {data.active
                ? `Modo mantenimiento hasta el ${formatDate(data.until)}`
                : 'Modo mantenimiento'}
            </div>
            <p className="text-muted-foreground">
              {data.active
                ? `Los avisos del sistema están callados. Termina solo; lo que siga mal entonces se avisará.${data.startedBy ? ` Lo activó ${data.startedBy}.` : ''}${data.note ? ` «${data.note}»` : ''}`
                : 'Actívalo antes de desplegar para no recibir avisos de lo que se para un momento.'}
            </p>
          </div>
        </div>
        {isSuperadmin &&
          (data.active ? (
            <Button
              variant="outline"
              disabled={end.isPending}
              onClick={() => end.mutate(undefined, { onError })}
            >
              Terminar ahora
            </Button>
          ) : (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                start.mutate(
                  { minutes, note: note.trim() || undefined },
                  { onSuccess: () => setNote(''), onError },
                );
              }}
            >
              <select
                aria-label="Duración del mantenimiento"
                className="h-9 rounded-md border border-input bg-background px-2 text-base sm:text-sm"
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              >
                {MAINTENANCE_MINUTES.map((m) => (
                  <option key={m} value={m}>
                    {durationLabel(m)}
                  </option>
                ))}
              </select>
              <Input
                aria-label="Motivo (opcional)"
                placeholder="Motivo (opcional)"
                maxLength={200}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="w-48"
              />
              <Button type="submit" variant="outline" disabled={start.isPending}>
                Activar
              </Button>
            </form>
          ))}
      </CardContent>
    </Card>
  );
}
