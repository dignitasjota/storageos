'use client';

import { pluralEs } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { ChannelStatusCard } from './channel-status-card';
import { ChatAlertsCard } from './chat-alerts-card';
import { DeliveryCard } from './delivery-card';
import { HistoryCard } from './history-card';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useAdminPlatformAlerts,
  useRunPlatformAlerts,
  useRunWeeklyDigest,
  useUpdatePlatformAlerts,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

export default function PlatformAlertsPage() {
  const canEdit = useIsSuperadmin();
  const { data, isLoading, refetch } = useAdminPlatformAlerts();
  const update = useUpdatePlatformAlerts();
  const run = useRunPlatformAlerts();
  const runDigest = useRunWeeklyDigest();

  const [form, setForm] = useState({
    enabled: false,
    alertEmail: '',
    notifyPastDue: true,
    notifyTrialExpiring: true,
    trialExpiringDays: 3,
    weeklyDigestEnabled: false,
    instantAlertsEnabled: true,
    dailyHour: 7,
    chatContactEnabled: true,
  });

  useEffect(() => {
    if (data) {
      setForm({
        enabled: data.enabled,
        alertEmail: data.alertEmail ?? '',
        notifyPastDue: data.notifyPastDue,
        notifyTrialExpiring: data.notifyTrialExpiring,
        trialExpiringDays: data.trialExpiringDays,
        weeklyDigestEnabled: data.weeklyDigestEnabled,
        instantAlertsEnabled: data.instantAlertsEnabled,
        dailyHour: data.dailyHour,
        chatContactEnabled: data.chatContactEnabled,
      });
    }
  }, [data]);

  async function onSave() {
    try {
      await update.mutateAsync(form);
      toast.success('Alertas actualizadas.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function onRun() {
    try {
      const res = await run.mutateAsync();
      if (res.sent) {
        toast.success(
          `Aviso enviado: ${pluralEs(res.pastDue, 'pago pendiente', 'pagos pendientes')} y ${pluralEs(res.trialExpiring, 'prueba por terminar', 'pruebas por terminar')}.`,
        );
      } else if (res.reason === 'delivery_failed') {
        toast.error('No ha llegado a ninguna dirección. Mira el motivo en «Avisos enviados».');
      } else {
        toast.info(
          res.reason === 'no_signals'
            ? 'No hay nada de lo que avisar ahora mismo.'
            : 'El aviso diario está desactivado o no tiene email de destino.',
        );
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function onRunDigest() {
    try {
      const res = await runDigest.mutateAsync();
      if (res.sent) {
        toast.success('Resumen semanal de KPIs enviado.');
      } else if (res.reason === 'delivery_failed') {
        toast.error('El resumen no ha llegado. Mira el motivo en «Avisos enviados».');
      } else if (res.reason === 'no_channel') {
        toast.info('Configura Telegram o Slack, o activa el resumen por email.');
      } else {
        toast.info('Activa el resumen semanal y configura un email de destino.');
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  if (isLoading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  // Sin los ajustes no se pinta el formulario: guardarlo grabaría valores por defecto.
  if (!data) {
    return (
      <div className="px-4 py-4 sm:px-6 sm:py-6">
        <AdminError
          onRetry={() => void refetch()}
          message="No se han podido cargar los ajustes de las alertas."
        />
      </div>
    );
  }

  const validDays = form.trialExpiringDays >= 1 && form.trialExpiringDays <= 30;
  const canSave = canEdit && validDays && !update.isPending;
  // «Enviar ahora» usa lo guardado, no lo que está escrito sin guardar.
  const dirty = (Object.keys(form) as (keyof typeof form)[]).some(
    (key) => form[key] !== (key === 'alertEmail' ? (data.alertEmail ?? '') : data[key]),
  );

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Alertas al admin</h1>
        <p className="text-sm text-muted-foreground">
          Lo que te llega a ti: el aviso diario por email con los tenants con el pago pendiente y
          las pruebas que terminan, el resumen semanal, lo urgente al momento y los avisos por
          Telegram o Slack.
        </p>
      </div>

      <ChannelStatusCard />

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle className="text-base">Aviso diario y destinatarios</CardTitle>
          <CardDescription>
            Cada día a la hora que elijas (hora de España), solo si hay algo, con la deuda total y
            lo nuevo desde el aviso anterior. No cuenta las cuentas exentas ni las suspendidas. El
            gasto de IA tiene su propio aviso: al llegar al 80 % del umbral de{' '}
            <Link href="/admin/ai" className="text-primary hover:underline">
              Asistente IA
            </Link>
            , al superarlo y si la previsión del mes lo supera.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={form.enabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, enabled: v === true }))}
            />
            Activar el aviso diario por email
          </label>
          <div className="space-y-1">
            <Label>Emails de destino</Label>
            <Input
              type="text"
              inputMode="email"
              placeholder="tu@trasteros.pro, socio@trasteros.pro"
              value={form.alertEmail}
              onChange={(e) => setForm((f) => ({ ...f, alertEmail: e.target.value }))}
            />
            <p className="text-xs text-muted-foreground">
              Uno o varios, separados por comas. Reciben también el resumen semanal y los avisos de
              sistema, seguridad, correo saliente y gasto de IA, aunque el aviso diario esté
              apagado. Sin ninguno, los avisos de sistema (worker parado) van a los super admins.
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="daily-hour">Hora del aviso diario</Label>
            <select
              id="daily-hour"
              value={form.dailyHour}
              onChange={(e) => setForm((f) => ({ ...f, dailyHour: Number(e.target.value) }))}
              className="h-9 w-28 rounded-md border border-input bg-background px-2 text-base sm:text-sm"
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {String(h).padStart(2, '0')}:00
                </option>
              ))}
            </select>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={form.notifyPastDue}
              onCheckedChange={(v) => setForm((f) => ({ ...f, notifyPastDue: v === true }))}
            />
            Avisar de pagos pendientes
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={form.notifyTrialExpiring}
              onCheckedChange={(v) => setForm((f) => ({ ...f, notifyTrialExpiring: v === true }))}
            />
            Avisar de pruebas que terminan pronto
          </label>
          <div className="space-y-1">
            <Label>Días de antelación de la prueba</Label>
            <Input
              type="number"
              min={1}
              max={30}
              value={Number.isNaN(form.trialExpiringDays) ? '' : form.trialExpiringDays}
              onChange={(e) =>
                setForm((f) => ({ ...f, trialExpiringDays: e.target.valueAsNumber }))
              }
              className="w-24"
            />
          </div>
          {!validDays && (
            <p className="text-xs text-destructive">Los días de antelación van de 1 a 30.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={onSave} disabled={!canSave}>
              Guardar
            </Button>
            <Button variant="outline" onClick={onRun} disabled={run.isPending || !canEdit || dirty}>
              Evaluar y enviar ahora
            </Button>
          </div>
          {dirty && (
            <p className="text-xs text-muted-foreground">
              Hay cambios sin guardar: guárdalos antes de enviar.
            </p>
          )}
        </CardContent>
      </Card>

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle className="text-base">Resumen semanal de KPIs</CardTitle>
          <CardDescription>
            Cada lunes a las 08:00 (hora de España), al email de arriba: lo cobrado, las altas y las
            bajas de la semana frente a la anterior, las cifras clave con lo que han cambiado, tus
            objetivos y los avisos de negocio.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={form.weeklyDigestEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, weeklyDigestEnabled: v === true }))}
            />
            Resumen semanal de KPIs por email
          </label>
          <div className="flex flex-wrap gap-2">
            <Button onClick={onSave} disabled={!canSave}>
              Guardar
            </Button>
            <Button
              variant="outline"
              onClick={onRunDigest}
              disabled={runDigest.isPending || !canEdit || dirty}
            >
              Enviar ahora
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle className="text-base">Lo urgente, al momento</CardTitle>
          <CardDescription>
            Tickets urgentes, pagos pendientes nuevos y dispositivos de acceso sin conexión: en el
            panel, en el móvil y por Telegram o Slack.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={form.instantAlertsEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, instantAlertsEnabled: v === true }))}
            />
            Avisar al momento de lo urgente de «Hoy»
          </label>
          <Button onClick={onSave} disabled={!canSave}>
            Guardar
          </Button>
        </CardContent>
      </Card>

      <p className="max-w-xl text-sm text-muted-foreground">
        Los correos automáticos a los tenants (bienvenida, fin de la prueba, impago) se activan y se
        redactan en{' '}
        <Link href="/admin/email-templates" className="text-primary hover:underline">
          Comunicación → Correos automáticos
        </Link>
        .
      </p>

      <ChatAlertsCard />

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle className="text-base">Mensajes de la web</CardTitle>
          <CardDescription>
            Cada mensaje del formulario de contacto de trasteros.pro te llega al momento por
            Telegram o Slack (si están configurados arriba), además de al email del formulario. El
            mismo interruptor manda el aviso de un lead que lleva horas sin atender.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={form.chatContactEnabled}
              onCheckedChange={(v) => setForm((f) => ({ ...f, chatContactEnabled: v === true }))}
            />
            Avisarme por chat de los mensajes de contacto y de los leads sin atender
          </label>
          <Button onClick={onSave} disabled={!canSave}>
            Guardar
          </Button>
        </CardContent>
      </Card>

      <DeliveryCard saved={data} />

      <HistoryCard />
    </div>
  );
}
