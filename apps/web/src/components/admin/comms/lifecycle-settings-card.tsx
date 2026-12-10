'use client';

import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { TenantLifecycleRunResultDto, TenantLifecycleSettingsDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  useLifecycleSettings,
  usePreviewLifecycleRun,
  useRunLifecycle,
  useSaveLifecycleSettings,
} from '@/lib/admin/comms-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

type SwitchKey = Exclude<keyof TenantLifecycleSettingsDto, 'lifecycleEnabled'>;

const SWITCHES: { key: SwitchKey; label: string; hint: string }[] = [
  {
    key: 'sendWelcome',
    label: 'Bienvenida',
    hint: 'Al activar su cuenta (verificar el email).',
  },
  {
    key: 'sendActivation',
    label: 'Ayuda para arrancar la prueba',
    hint: 'Día 3 sin locales, día 7 sin inquilinos y día 12 sin facturas (hasta el día 14). El del día 12 también te deja un seguimiento para llamarle.',
  },
  {
    key: 'sendTrialReminders',
    label: 'La prueba termina pronto',
    hint: '7, 3 y 1 día antes del fin. No sale a quien ya eligió cómo pagar.',
  },
  {
    key: 'sendTrialEnded',
    label: 'La prueba ha terminado',
    hint: 'Al pasar la cuenta a solo lectura. Con la casilla apagada la cuenta pasa a solo lectura igualmente, sin aviso.',
  },
  {
    key: 'sendFreePlan',
    label: 'Fin del plan gratuito',
    hint: 'Aviso 30 días antes y el día en que pasa a Basic.',
  },
  {
    key: 'sendSuspension',
    label: 'Cuenta suspendida',
    hint: 'El día de la suspensión y a los 7 y 14 días. Quien lo recibe es quien tiene que pagar: pensarlo antes de apagarlo.',
  },
  {
    key: 'sendUnverified',
    label: 'Cuentas sin activar',
    hint: 'A las 24 y 72 horas del registro (se revisa cada hora).',
  },
  {
    key: 'sendExtraTrial',
    label: 'Prueba gratis de un extra',
    hint: 'Cuando va a acabar y cuando ha acabado.',
  },
];

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Lo que haría «Enviar los pendientes ahora», en líneas para el diálogo. */
function previewLines(r: TenantLifecycleRunResultDto): string[] {
  const out: string[] = [];
  if (r.welcome) out.push(`${plural(r.welcome, 'bienvenida', 'bienvenidas')}`);
  if (r.activationNudges) {
    out.push(
      `${plural(r.activationNudges, 'correo de ayuda para arrancar', 'correos de ayuda para arrancar')}`,
    );
  }
  if (r.trialReminders) {
    out.push(
      `${plural(r.trialReminders, 'aviso de que la prueba termina', 'avisos de que la prueba termina')}`,
    );
  }
  if (r.suspensionNotices) {
    out.push(`${plural(r.suspensionNotices, 'aviso de suspensión', 'avisos de suspensión')}`);
  }
  if (r.trialsEnded) {
    out.push(
      `${plural(r.trialsEnded, 'prueba vencida pasará', 'pruebas vencidas pasarán')} a solo lectura (con su aviso si está encendido)`,
    );
  }
  if (r.freePlanMoves) {
    out.push(
      `${plural(r.freePlanMoves, 'cuenta del plan gratuito se avisará o pasará', 'cuentas del plan gratuito se avisarán o pasarán')} a Basic`,
    );
  }
  if (r.readOnlySuspended) {
    out.push(
      `${plural(r.readOnlySuspended, 'cuenta se suspenderá', 'cuentas se suspenderán')} por llevar 30 días en solo lectura sin pagar`,
    );
  }
  return out;
}

/** Qué correos automáticos salen a los tenants (los textos, en la misma página). */
export function LifecycleSettingsCard() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const settings = useLifecycleSettings();
  const save = useSaveLifecycleSettings();
  const preview = usePreviewLifecycleRun();
  const run = useRunLifecycle();
  const [form, setForm] = useState<TenantLifecycleSettingsDto | null>(null);

  useEffect(() => {
    if (settings.data && !form) setForm(settings.data);
  }, [settings.data, form]);

  const dirty = !!form && !!settings.data && JSON.stringify(form) !== JSON.stringify(settings.data);

  async function onSave() {
    if (!form || save.isPending) return;
    try {
      await save.mutateAsync(form);
      toast.success('Guardado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function onRun() {
    try {
      const res = await preview.mutateAsync();
      const lines = previewLines(res);
      if (lines.length === 0) {
        toast.info('No hay correos automáticos pendientes ahora mismo.');
        return;
      }
      const ok = await confirm({
        title: '¿Enviar los pendientes ahora?',
        description: (
          <div className="space-y-2 text-left">
            <p>Esto es lo que saldría o cambiaría ahora mismo:</p>
            <ul className="list-disc space-y-0.5 pl-5">
              {lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <p>
              Respeta los interruptores de arriba y se queda anotado en el registro de acciones.
              Cada correo sale una sola vez.
            </p>
          </div>
        ),
        confirmLabel: 'Enviar ahora',
      });
      if (!ok) return;
      const done = await run.mutateAsync();
      const sent =
        done.welcome + done.trialReminders + done.activationNudges + done.suspensionNotices;
      toast.success(
        `Hecho: ${plural(sent, 'correo encolado', 'correos encolados')}` +
          (done.trialsEnded
            ? `; ${plural(done.trialsEnded, 'prueba pasada', 'pruebas pasadas')} a solo lectura`
            : '') +
          (done.freePlanMoves
            ? `; ${plural(done.freePlanMoves, 'cuenta', 'cuentas')} del plan gratuito`
            : '') +
          (done.readOnlySuspended
            ? `; ${plural(done.readOnlySuspended, 'cuenta suspendida', 'cuentas suspendidas')}`
            : '') +
          '.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo ejecutar.');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Cuáles se envían</CardTitle>
        <CardDescription>
          Salen cada día a las 08:00 (hora de España); los de cuentas sin activar, cada hora. Cada
          correo se manda una sola vez por prueba o por episodio, solo a los propietarios con el
          email verificado (los de suspensión también al email de facturación). Una cuenta sin
          activar solo recibe los recordatorios de «activa tu cuenta».
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {settings.isError ? (
          <AdminError onRetry={() => void settings.refetch()} />
        ) : settings.isLoading || !form ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : (
          <>
            {!canEdit && (
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                Solo lectura: el rol de soporte puede ver qué correos salen, pero no cambiarlo.
              </p>
            )}
            <label className="flex items-start gap-2 text-sm font-medium">
              <Checkbox
                className="mt-0.5"
                disabled={!canEdit}
                checked={form.lifecycleEnabled}
                onCheckedChange={(v) => setForm({ ...form, lifecycleEnabled: v === true })}
              />
              <span>
                Enviar los correos automáticos
                <span className="block text-xs font-normal text-muted-foreground">
                  Apagado, no sale ninguno de esta lista (las cuentas siguen cambiando de estado:
                  las pruebas vencen, el plan gratuito pasa a Basic y se suspende a quien lleva 30
                  días en solo lectura).
                </span>
              </span>
            </label>
            <div className={`space-y-2 pl-6 ${form.lifecycleEnabled ? '' : 'opacity-50'}`}>
              {SWITCHES.map((t) => (
                <label key={t.key} className="flex items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    disabled={!canEdit}
                    checked={form[t.key]}
                    onCheckedChange={(v) => setForm({ ...form, [t.key]: v === true })}
                  />
                  <span>
                    {t.label}
                    <span className="block text-xs text-muted-foreground">{t.hint}</span>
                  </span>
                </label>
              ))}
            </div>
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              El aviso de pago pendiente de la cuota se escribe y se apaga en{' '}
              <Link href="/admin/platform-dunning" className="font-medium underline">
                Recordatorios de impago
              </Link>
              .
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void onSave()} disabled={!dirty || save.isPending || !canEdit}>
                Guardar
              </Button>
              <Button
                variant="outline"
                onClick={() => void onRun()}
                disabled={preview.isPending || run.isPending || !canEdit}
              >
                {preview.isPending || run.isPending ? (
                  <Loader2 className="mr-1.5 size-4 animate-spin" />
                ) : null}
                Enviar los pendientes ahora
              </Button>
            </div>
            {dirty && (
              <p className="text-xs text-muted-foreground">
                Hay cambios sin guardar: «Enviar los pendientes ahora» usa lo que está guardado.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
