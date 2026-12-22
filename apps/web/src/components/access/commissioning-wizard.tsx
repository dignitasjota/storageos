'use client';

import {
  type CommissioningDto,
  type CommissioningStepDto,
  type CommissioningStepKey,
} from '@storageos/shared';
import { CheckCircle2, CircleDashed, Download, Loader2, Lock, XCircle } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useCommissioning, useCommissioningActions } from '@/lib/access/hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const STEP_ICON = {
  ok: <CheckCircle2 className="size-5 text-green-600" aria-label="Hecho" />,
  failed: <XCircle className="size-5 text-destructive" aria-label="Con problemas" />,
  running: <Loader2 className="size-5 animate-spin text-primary" aria-label="En curso" />,
  pending: <CircleDashed className="size-5 text-muted-foreground" aria-label="Pendiente" />,
  blocked: <Lock className="size-5 text-muted-foreground/60" aria-label="Bloqueado" />,
} as const;

/** El texto del botón principal de cada paso. */
const RUN_LABEL: Partial<Record<CommissioningStepKey, [string, string]>> = {
  connection: ['Comprobar', 'Volver a comprobar'],
  controller: ['Comprobar', 'Volver a comprobar'],
  open_door: ['Abrir la puerta', 'Reintentar'],
  test_code: ['Crear código de prueba', 'Reintentar con otro código'],
  remove_code: ['Retirar el código', 'Reintentar'],
};

function download(summary: string, facility: string) {
  const blob = new Blob([summary], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `puesta-en-marcha-${facility.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

/** «Poner en marcha un centro»: pasos guiados con el estado en vivo de cada comprobación. */
export function CommissioningWizard({
  gatewayId,
  open,
  onOpenChange,
}: {
  gatewayId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const query = useCommissioning(open ? gatewayId : null);
  const actions = useCommissioningActions(gatewayId);
  const [deviceId, setDeviceId] = useState('');
  const c = query.data;

  async function act<T>(p: Promise<T>) {
    try {
      await p;
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido hacer.');
    }
  }

  const allOk = !!c && c.state === 'running' && c.steps.every((s) => s.status === 'ok');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Poner en marcha {c ? c.facilityName : 'el centro'}</DialogTitle>
          <DialogDescription>
            Comprueba, paso a paso, que el gateway, la controladora y una puerta funcionan antes de
            dar el centro por listo. Ponte delante de la puerta: se abrirá de verdad.
          </DialogDescription>
        </DialogHeader>

        {query.isError && !c ? (
          <p className="text-sm text-destructive">
            No se ha podido cargar el estado.{' '}
            <button className="underline" onClick={() => void query.refetch()}>
              Reintentar
            </button>
          </p>
        ) : !c ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : c.state === 'idle' ? (
          <div className="space-y-3 text-sm">
            {c.commissionedAt && (
              <p className="text-muted-foreground">
                Ya se puso en marcha el {formatDateTime(c.commissionedAt)}. Puedes repetir la
                prueba.
              </p>
            )}
            {c.doors.length === 0 ? (
              <p className="text-destructive">
                Este centro no tiene todavía ninguna puerta conectada a una controladora. Pídele a
                soporte que la dé de alta.
              </p>
            ) : (
              <>
                <label className="block space-y-1">
                  <span className="text-muted-foreground">Puerta con la que se prueba</span>
                  <select
                    className="w-full rounded-md border bg-background px-2 py-2"
                    value={deviceId}
                    onChange={(e) => setDeviceId(e.target.value)}
                  >
                    <option value="">{c.doors[0]!.name} (la primera)</option>
                    {c.doors.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.name} · {d.controllerName}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  disabled={actions.start.isPending}
                  onClick={() => void act(actions.start.mutateAsync(deviceId || undefined))}
                >
                  Empezar
                </Button>
              </>
            )}
          </div>
        ) : c.state === 'done' ? (
          <div className="space-y-3 text-sm">
            <p className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="size-5 text-green-600" />
              Centro en marcha
              {c.commissionedAt ? ` desde el ${formatDateTime(c.commissionedAt)}` : ''}
            </p>
            {c.summary && (
              <pre className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3 text-xs">
                {c.summary}
              </pre>
            )}
            <div className="flex flex-wrap gap-2">
              {c.summary && (
                <Button variant="outline" onClick={() => download(c.summary!, c.facilityName)}>
                  <Download className="mr-1 size-4" /> Descargar el resumen
                </Button>
              )}
              <Button
                variant="ghost"
                onClick={() => void act(actions.start.mutateAsync(undefined))}
              >
                Repetir la prueba
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {c.door && (
              <p className="text-xs text-muted-foreground">
                Probando la puerta «{c.door.name}» de {c.controller?.name ?? 'la controladora'}.
              </p>
            )}
            <ol className="space-y-3">
              {c.steps.map((s, i) => (
                <StepRow
                  key={s.key}
                  index={i + 1}
                  step={s}
                  data={c}
                  busy={actions.run.isPending || actions.confirmEntry.isPending}
                  onRun={() => void act(actions.run.mutateAsync(s.key))}
                  onConfirm={() => void act(actions.confirmEntry.mutateAsync())}
                />
              ))}
            </ol>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              <p className="text-xs text-muted-foreground">
                Se actualiza solo cada pocos segundos.
              </p>
              <Button
                disabled={!allOk || actions.complete.isPending}
                onClick={() => void act(actions.complete.mutateAsync())}
              >
                Terminar la puesta en marcha
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function StepRow({
  index,
  step,
  data,
  busy,
  onRun,
  onConfirm,
}: {
  index: number;
  step: CommissioningStepDto;
  data: CommissioningDto;
  busy: boolean;
  onRun: () => void;
  onConfirm: () => void;
}) {
  const label = RUN_LABEL[step.key];
  const retry = step.status !== 'pending';
  return (
    <li className="flex gap-3 rounded-md border p-3 text-sm">
      <span className="mt-0.5 shrink-0">{STEP_ICON[step.status]}</span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium">
          {index}. {step.label}
        </p>
        {step.message && (
          <p className={step.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
            {step.message}
          </p>
        )}
        {step.key === 'test_code' && data.testCode && step.status !== 'ok' && (
          <div className="rounded-md bg-muted p-2">
            <p className="text-xs text-muted-foreground">Tecléalo en la puerta:</p>
            <p className="font-mono text-lg">
              {data.testCode.keypadNumber !== null && `${data.testCode.keypadNumber} + `}
              {data.testCode.pin}
            </p>
            <p className="text-xs text-muted-foreground">
              Caduca a las{' '}
              {new Date(data.testCode.expiresAt).toLocaleTimeString('es-ES', {
                hour: '2-digit',
                minute: '2-digit',
              })}
              .
            </p>
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {step.canRun && label && (
            <Button
              size="sm"
              variant={
                step.status === 'failed' || step.status === 'pending' ? 'default' : 'outline'
              }
              disabled={busy}
              onClick={onRun}
            >
              {retry ? label[1] : label[0]}
            </Button>
          )}
          {step.canConfirm && (
            <Button size="sm" variant="outline" disabled={busy} onClick={onConfirm}>
              Ha entrado, lo confirmo yo
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}
