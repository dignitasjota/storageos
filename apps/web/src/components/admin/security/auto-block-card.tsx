'use client';

import {
  AUTO_BLOCK_UNDO_DAYS,
  AUTO_BLOCK_WINDOW_MINUTES,
  type UpdatePlatformSecuritySettingsInput,
} from '@storageos/shared';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminSecuritySettings, useUpdateAdminSecuritySettings } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

function parseInRange(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

/** Bloqueo temporal automático de las IP que no paran de fallar. */
export function AutoBlockCard() {
  const settings = useAdminSecuritySettings();
  const update = useUpdateAdminSecuritySettings();
  const confirm = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [thresholdText, setThresholdText] = useState<string | null>(null);
  const [hoursText, setHoursText] = useState<string | null>(null);

  if (settings.isError) {
    return (
      <AdminError
        message="No se pudo cargar el bloqueo automático."
        onRetry={() => void settings.refetch()}
      />
    );
  }
  if (!settings.data) return null;
  const data = settings.data;
  const enabled = data.autoBlockEnabled;
  const thresholdValue = thresholdText ?? String(data.autoBlockThreshold);
  const hoursValue = hoursText ?? String(data.autoBlockHours);
  const threshold = parseInRange(thresholdValue, 10, 1000);
  const hours = parseInRange(hoursValue, 1, 720);
  const invalid = threshold === null || hours === null;
  const changes: UpdatePlatformSecuritySettingsInput = {
    ...(threshold !== null && threshold !== data.autoBlockThreshold
      ? { autoBlockThreshold: threshold }
      : {}),
    ...(hours !== null && hours !== data.autoBlockHours ? { autoBlockHours: hours } : {}),
  };

  async function send(input: UpdatePlatformSecuritySettingsInput, done: string) {
    try {
      await update.mutateAsync(input);
      setThresholdText(null);
      setHoursText(null);
      toast.success(done);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error de la API.');
    }
  }

  async function toggle() {
    if (enabled) {
      await send({ autoBlockEnabled: false }, 'Bloqueo automático apagado.');
      return;
    }
    if (invalid) return;
    const ok = await confirm({
      title: '¿Encender el bloqueo automático?',
      description: `Una IP con ${threshold} fallos en ${AUTO_BLOCK_WINDOW_MINUTES} minutos quedará bloqueada ${hours} h. Te avisaremos cada vez y podrás deshacerlo.`,
      confirmLabel: 'Encender',
    });
    if (!ok) return;
    await send({ ...changes, autoBlockEnabled: true }, 'Bloqueo automático encendido.');
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Bloqueo automático: {enabled ? 'encendido' : 'apagado'}</CardTitle>
        <CardDescription>
          Bloquea un rato la IP que no para de fallar y te avisa, con un botón para deshacerlo (esa
          IP no se vuelve a bloquear sola en {AUTO_BLOCK_UNDO_DAYS} días). Nunca bloquea una IP
          desde la que haya entrado un super admin en el último mes, una red interna ni una que usen
          varias personas. Se revisa cada 5 minutos.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="auto-threshold">Fallos en una hora (10 a 1000)</Label>
          <Input
            id="auto-threshold"
            inputMode="numeric"
            className="w-28"
            disabled={!isSuperadmin}
            aria-invalid={threshold === null}
            value={thresholdValue}
            onChange={(e) => setThresholdText(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="auto-hours">Horas bloqueada (1 a 720)</Label>
          <Input
            id="auto-hours"
            inputMode="numeric"
            className="w-28"
            disabled={!isSuperadmin}
            aria-invalid={hours === null}
            value={hoursValue}
            onChange={(e) => setHoursText(e.target.value)}
          />
        </div>
        <Button
          variant={enabled ? 'outline' : 'default'}
          disabled={!isSuperadmin || update.isPending || (!enabled && invalid)}
          onClick={() => void toggle()}
        >
          {enabled ? 'Apagar' : 'Encender'}
        </Button>
        <Button
          variant="outline"
          disabled={
            !isSuperadmin || update.isPending || invalid || Object.keys(changes).length === 0
          }
          onClick={() => void send(changes, 'Guardado.')}
        >
          Guardar
        </Button>
        {invalid && (
          <p className="w-full text-sm text-destructive">
            Escribe los fallos (10 a 1000) y las horas (1 a 720).
          </p>
        )}
      </CardContent>
    </Card>
  );
}
