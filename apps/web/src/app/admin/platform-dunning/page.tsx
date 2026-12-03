'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { CardNoticesCard } from './card-notices-card';
import { DunningHistoryCard } from './history-card';
import { DunningPreviewCard } from './preview-card';
import { RenewalNoticeCard } from './renewal-notice-card';
import { DunningTemplatesCard } from './templates-card';

import type { DunningRunResultDto, PlatformDunningSettingsDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useAdminPlatformDunningSettings,
  useRunDunning,
  useUpdatePlatformDunningSettings,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';

/** Los días se escriben como texto: se pueden vaciar y no aparece un «0» delante. */
type Form = {
  enabled: boolean;
  reminder1Days: string;
  reminder2Days: string;
  suspendDays: string;
};

type DayField = 'reminder1Days' | 'reminder2Days' | 'suspendDays';

const FIELDS: { key: DayField; label: string; of: string; min: number }[] = [
  { key: 'reminder1Days', label: 'Primer recordatorio', of: 'del primer recordatorio', min: 0 },
  { key: 'reminder2Days', label: 'Segundo recordatorio', of: 'del segundo recordatorio', min: 1 },
  { key: 'suspendDays', label: 'Suspensión de la cuenta', of: 'de la suspensión', min: 2 },
];

function toForm(d: PlatformDunningSettingsDto): Form {
  return {
    enabled: d.enabled,
    reminder1Days: String(d.reminder1Days),
    reminder2Days: String(d.reminder2Days),
    suspendDays: String(d.suspendDays),
  };
}

/** Comprueba el formulario y devuelve el error de cada campo (en palabras). */
function validate(f: Form): Partial<Record<DayField, string>> {
  const errors: Partial<Record<DayField, string>> = {};
  const values: Partial<Record<DayField, number>> = {};
  for (const { key, of, min } of FIELDS) {
    const raw = f[key].trim();
    if (raw === '') {
      errors[key] = `Indica los días ${of}.`;
      continue;
    }
    const n = Number(raw);
    if (n < min) errors[key] = `No puede ser menor de ${min} ${min === 1 ? 'día' : 'días'}.`;
    else if (n > 365) errors[key] = 'No puede pasar de 365 días.';
    else values[key] = n;
  }
  const { reminder1Days: r1, reminder2Days: r2, suspendDays: s } = values;
  if (r1 !== undefined && r2 !== undefined && r2 <= r1) {
    errors.reminder2Days = 'Tiene que ir al menos un día después del primer recordatorio.';
  }
  if (r2 !== undefined && s !== undefined && s <= r2) {
    errors.suspendDays = 'Tiene que ir al menos un día después del segundo recordatorio.';
  }
  return errors;
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.body.message || 'No se ha podido completar.';
  return 'No se ha podido conectar con el servidor. Inténtalo de nuevo.';
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function runSummary(r: DunningRunResultDto): string {
  const parts = [
    plural(r.reminders, 'recordatorio enviado', 'recordatorios enviados'),
    plural(r.suspended, 'cuenta suspendida', 'cuentas suspendidas'),
  ];
  if (r.markedPastDue) {
    parts.push(plural(r.markedPastDue, 'cuota pasa', 'cuotas pasan') + ' a pago pendiente');
  }
  if (r.addonsSuspended) {
    parts.push(plural(r.addonsSuspended, 'extra suspendido', 'extras suspendidos'));
  }
  if (r.paused) {
    parts.push(plural(r.paused, 'tenant con promesa de pago', 'tenants con promesa de pago'));
  }
  if (r.promisesExpired) {
    parts.push(plural(r.promisesExpired, 'promesa vencida', 'promesas vencidas'));
  }
  if (r.undelivered) {
    parts.push(plural(r.undelivered, 'aviso no ha llegado', 'avisos no han llegado'));
  }
  return parts.join(' · ');
}

export default function PlatformDunningPage() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const settings = useAdminPlatformDunningSettings();
  const update = useUpdatePlatformDunningSettings();
  const run = useRunDunning();
  const [form, setForm] = useState<Form | null>(null);

  const data = settings.data;
  useEffect(() => {
    if (data && !form) setForm(toForm(data));
  }, [data, form]);

  const header = (
    <div>
      <h1 className="text-2xl font-semibold tracking-tight">Recordatorios de impago</h1>
      <p className="text-sm text-muted-foreground">
        Cuando un tenant no paga la cuota de su suscripción, se le escribe dos veces y, si sigue sin
        pagar, su cuenta se suspende (el panel queda en solo lectura y no se cobra a sus
        inquilinos). Al pagar, vuelve a funcionar sola.
      </p>
    </div>
  );

  if (settings.isError) {
    return (
      <div className="mx-auto max-w-4xl space-y-4 px-4 py-4 sm:px-6 sm:py-6">
        {header}
        <AdminError
          message="No se ha podido cargar la configuración."
          onRetry={() => void settings.refetch()}
        />
      </div>
    );
  }
  if (!form || !data) {
    return (
      <div className="mx-auto max-w-4xl space-y-4 px-4 py-4 sm:px-6 sm:py-6">
        {header}
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const saved = data;
  const errors = validate(form);
  const hasErrors = Object.keys(errors).length > 0;
  const savedForm = toForm(saved);
  const dirty =
    form.enabled !== savedForm.enabled ||
    FIELDS.some(({ key }) => form[key].trim() !== savedForm[key]);
  const set = (patch: Partial<Form>) => setForm((f) => (f ? { ...f, ...patch } : f));

  async function onSave() {
    if (!form || hasErrors) return;
    if (form.enabled && !saved.enabled) {
      const ok = await confirm({
        title: 'Activar los recordatorios de impago',
        description:
          'Los impagos que ya existen empiezan a contar desde hoy: primero reciben el primer recordatorio y, con los días que has puesto entre pasos, el segundo y la suspensión. Nadie se suspende el día que se activa.',
        confirmLabel: 'Activar',
      });
      if (!ok) return;
    }
    try {
      const res = await update.mutateAsync({
        enabled: form.enabled,
        reminder1Days: Number(form.reminder1Days),
        reminder2Days: Number(form.reminder2Days),
        suspendDays: Number(form.suspendDays),
      });
      setForm(toForm(res));
      toast.success('Configuración guardada.');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function onRun() {
    const ok = await confirm({
      title: 'Ejecutar ahora',
      description: saved.enabled
        ? 'Hace lo mismo que la revisión de cada mañana: pasa a «pago pendiente» las cuotas vencidas, envía los recordatorios que toquen hoy y suspende las cuentas (y los extras sin pagar) a las que ya les toca. Usa la configuración guardada.'
        : 'Los recordatorios están desactivados: solo se pasan a «pago pendiente» las cuotas vencidas y se avisa en el panel. No se envía ningún recordatorio ni se suspende ninguna cuenta.',
      confirmLabel: 'Ejecutar',
      destructive: saved.enabled,
    });
    if (!ok) return;
    try {
      const res = await run.mutateAsync();
      if (!res.enabled) {
        toast.success(
          `Los recordatorios están desactivados: no se ha enviado nada.${res.markedPastDue ? ` ${plural(res.markedPastDue, 'cuota pasa', 'cuotas pasan')} a pago pendiente.` : ''}`,
        );
      } else {
        toast.success(runSummary(res));
      }
      if (res.failed) {
        toast.warning(
          `Algo ha fallado con ${plural(res.failed, 'tenant', 'tenants')}; el resto se ha hecho. Vuelve a intentarlo más tarde.`,
        );
      }
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      {header}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Configuración</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!canEdit && (
            <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
              Solo un superadmin puede cambiar esta configuración o ejecutarla.
            </p>
          )}
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={form.enabled}
              disabled={!canEdit}
              onChange={(e) => set({ enabled: e.target.checked })}
            />
            <span>
              Enviar los recordatorios y suspender las cuentas que no pagan
              <span className="block text-xs text-muted-foreground">
                {saved.enabled
                  ? `Activado${saved.enabledAt ? ` desde el ${formatDate(saved.enabledAt)}` : ''}. Se revisa cada mañana a las 08:00.`
                  : 'Desactivado. Aun así, cada mañana las cuotas vencidas pasan a «pago pendiente» y el tenant ve el aviso en su panel.'}
              </span>
            </span>
          </label>

          <fieldset disabled={!canEdit} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {FIELDS.map(({ key, label }) => (
              <div key={key} className="space-y-1">
                <Label htmlFor={`dunning-${key}`}>{label}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    id={`dunning-${key}`}
                    inputMode="numeric"
                    value={form[key]}
                    aria-invalid={!!errors[key]}
                    aria-describedby={errors[key] ? `dunning-${key}-error` : undefined}
                    onChange={(e) => set({ [key]: e.target.value.replace(/[^\d]/g, '') })}
                  />
                  <span className="text-sm text-muted-foreground">días</span>
                </div>
                {errors[key] && (
                  <p id={`dunning-${key}-error`} className="text-xs text-destructive">
                    {errors[key]}
                  </p>
                )}
              </div>
            ))}
          </fieldset>

          <div className="space-y-1 text-xs text-muted-foreground">
            <p>
              Días desde el día en que debía pagar (con un adeudo devuelto, desde la devolución).
              Cada paso va al menos un día después del anterior: nunca salen dos el mismo día.
            </p>
            <p>
              No se reclama lo que se está cobrando: una cuota domiciliada con la orden firmada
              mientras su remesa no se ha presentado o está en el banco, ni un cobro con tarjeta que
              aún tiene reintentos. Tampoco a quien ha pedido la baja.
            </p>
            <p>
              Los días de suspensión también se aplican a los extras que se pagan aparte: un extra
              sin pagar ese tiempo se desactiva (y se avisa al tenant).
            </p>
          </div>

          {canEdit && (
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <Button
                variant="outline"
                onClick={onRun}
                disabled={run.isPending || dirty}
                title={dirty ? 'Guarda los cambios antes de ejecutar' : undefined}
              >
                {run.isPending ? 'Ejecutando…' : 'Ejecutar ahora'}
              </Button>
              <Button onClick={onSave} disabled={update.isPending || hasErrors || !dirty}>
                {update.isPending ? 'Guardando…' : 'Guardar'}
              </Button>
            </div>
          )}
          {canEdit && dirty && (
            <p className="text-xs text-muted-foreground">
              Tienes cambios sin guardar. «Ejecutar ahora» usa la configuración guardada.
            </p>
          )}
        </CardContent>
      </Card>

      <RenewalNoticeCard />
      <CardNoticesCard />
      <DunningPreviewCard />
      <DunningHistoryCard />
      <DunningTemplatesCard />
    </div>
  );
}
