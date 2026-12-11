'use client';

import {
  ADMIN_ALERT_CHANNELS,
  ADMIN_ALERT_CHANNEL_LABELS,
  ADMIN_ALERT_TYPES,
  ADMIN_ALERT_TYPE_INFO,
  type AdminAlertChannel,
  type AdminAlertDeliveryDto,
  type AdminAlertType,
  type PlatformAlertSettingsDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAlertDelivery, useUpdateAlertDelivery } from '@/lib/admin/alert-center-hooks';
import { useChatAlertSettings } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { useAdminWhatsappAi } from '@/lib/admin/whatsapp-ai-hooks';
import { ApiError } from '@/lib/auth/api';

const REMINDERS: [string, string][] = [
  ['', 'Cada aviso a su ritmo (sistema 6 h, IA 24 h, correo 7 días)'],
  ['6', 'Cada 6 horas'],
  ['24', 'Cada día'],
  ['72', 'Cada 3 días'],
  ['168', 'Cada semana'],
  ['0', 'No recordar (salvo lo del sistema)'],
];

/**
 * Qué aviso llega por cada canal, las horas de silencio y los recordatorios.
 * `saved` son los ajustes de las otras tarjetas: lo apagado allí se dice aquí.
 */
export function DeliveryCard({ saved }: { saved: PlatformAlertSettingsDto }) {
  const canEdit = useIsSuperadmin();
  const q = useAlertDelivery();
  const chat = useChatAlertSettings();
  const whatsappAi = useAdminWhatsappAi();
  const update = useUpdateAlertDelivery();
  const [form, setForm] = useState<AdminAlertDeliveryDto | null>(null);

  useEffect(() => {
    if (q.data) setForm(q.data);
  }, [q.data]);

  if (!form) {
    return (
      <Card className="max-w-3xl">
        <CardHeader>
          <CardTitle className="text-base">Qué te llega y por dónde</CardTitle>
        </CardHeader>
        <CardContent>
          {q.isError ? (
            <AdminError
              onRetry={() => void q.refetch()}
              message="No se han podido cargar los canales."
            />
          ) : (
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          )}
        </CardContent>
      </Card>
    );
  }

  const c = chat.data;
  /** El aviso está apagado en su propia tarjeta: la casilla no cambia nada. */
  const switchedOff = (type: AdminAlertType, channel: AdminAlertChannel): boolean => {
    const byChat = channel === 'telegram' || channel === 'slack';
    switch (type) {
      case 'daily':
        return channel === 'email' ? !saved.enabled : !!c && !c.dailyEnabled;
      case 'weekly':
        return channel === 'email' ? !saved.weeklyDigestEnabled : !!c && !c.weeklyEnabled;
      case 'today':
        return !saved.instantAlertsEnabled;
      case 'commercial':
        return !!c && !c.commercialEnabled;
      case 'contact':
      case 'lead_unattended':
        return byChat && !saved.chatContactEnabled;
      case 'business':
        return !form.businessInstant;
      case 'ai_limits':
        return !!whatsappAi.data && !whatsappAi.data.limitAlertsEnabled;
      default:
        return false;
    }
  };
  const toggle = (type: AdminAlertType, channel: AdminAlertChannel, on: boolean) => {
    const current = form.channelsOff[type] ?? [];
    const next = on ? current.filter((x) => x !== channel) : [...current, channel];
    setForm({ ...form, channelsOff: { ...form.channelsOff, [type]: next } });
  };
  const validQuiet =
    !form.quietEnabled ||
    (!!form.quietStart && !!form.quietEnd && form.quietStart !== form.quietEnd);

  function save() {
    if (!form) return;
    update.mutate(form, {
      onSuccess: () => toast.success('Guardado.'),
      onError: (err) => toast.error(err instanceof ApiError ? err.body.message : 'Error'),
    });
  }

  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle className="text-base">Qué te llega y por dónde</CardTitle>
        <CardDescription>
          Desmarca lo que no quieras por algún canal; en la campana del panel sale siempre. Lo del
          sistema y la seguridad no se puede quitar. Para el móvil, activa los avisos en{' '}
          <Link href="/admin/notifications" className="text-primary hover:underline">
            Notificaciones
          </Link>
          .
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="pb-2 pr-2 text-left font-normal">Aviso</th>
                {ADMIN_ALERT_CHANNELS.map((channel) => (
                  <th key={channel} className="w-16 pb-2 text-center font-normal">
                    {ADMIN_ALERT_CHANNEL_LABELS[channel]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {ADMIN_ALERT_TYPES.map((type) => {
                const info = ADMIN_ALERT_TYPE_INFO[type];
                return (
                  <tr key={type}>
                    <td className="py-2 pr-2">{info.label}</td>
                    {ADMIN_ALERT_CHANNELS.map((channel) => {
                      if (!info.channels.includes(channel)) {
                        return (
                          <td key={channel} className="py-2 text-center text-muted-foreground">
                            —
                          </td>
                        );
                      }
                      if (switchedOff(type, channel)) {
                        return (
                          <td
                            key={channel}
                            className="py-2 text-center text-xs text-muted-foreground"
                            title="Este aviso está apagado"
                          >
                            apagado
                          </td>
                        );
                      }
                      return (
                        <td key={channel} className="py-2 text-center">
                          <Checkbox
                            aria-label={`${info.label} por ${ADMIN_ALERT_CHANNEL_LABELS[channel]}`}
                            checked={!!info.critical || !form.channelsOff[type]?.includes(channel)}
                            disabled={!!info.critical || !canEdit}
                            onCheckedChange={(v) => toggle(type, channel, v === true)}
                          />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={form.businessInstant}
              onCheckedChange={(v) => setForm({ ...form, businessInstant: v === true })}
            />
            <span>
              Avisarme al momento de lo importante del negocio
              <span className="block text-xs text-muted-foreground">
                Un cliente grande en riesgo, un contracargo o una caída del MRR, sin esperar al
                lunes. Con los umbrales de los avisos de negocio de{' '}
                <Link href="/admin/metrics" className="text-primary hover:underline">
                  Métricas
                </Link>
                .
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={form.resolvedNotices}
              onCheckedChange={(v) => setForm({ ...form, resolvedNotices: v === true })}
            />
            <span>
              Avisarme también cuando un problema se resuelve
              <span className="block text-xs text-muted-foreground">
                Worker, tareas, correo saliente, IA y canales de aviso.
              </span>
            </span>
          </label>
          <div className="space-y-1">
            <Label htmlFor="alert-reminders">Recordar un problema que sigue abierto</Label>
            <select
              id="alert-reminders"
              value={form.reminderHours === null ? '' : String(form.reminderHours)}
              onChange={(e) =>
                setForm({
                  ...form,
                  reminderHours: e.target.value === '' ? null : Number(e.target.value),
                })
              }
              className="h-9 w-full max-w-md rounded-md border border-input bg-background px-2 text-base sm:text-sm"
            >
              {REMINDERS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
              {form.reminderHours !== null &&
                !REMINDERS.some(([v]) => v === String(form.reminderHours)) && (
                  <option value={String(form.reminderHours)}>
                    Cada {form.reminderHours} horas
                  </option>
                )}
            </select>
          </div>
        </div>

        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={form.quietEnabled}
              onCheckedChange={(v) => setForm({ ...form, quietEnabled: v === true })}
            />
            <span>
              Horas de silencio
              <span className="block text-xs text-muted-foreground">
                Lo que llegue en ese rato (email, chat y móvil) sale junto al terminar. El worker
                parado y la seguridad suenan siempre. Hora de España.
              </span>
            </span>
          </label>
          {form.quietEnabled && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Label htmlFor="quiet-start">De</Label>
              <Input
                id="quiet-start"
                type="time"
                className="w-32"
                value={form.quietStart}
                onChange={(e) => setForm({ ...form, quietStart: e.target.value })}
              />
              <Label htmlFor="quiet-end">a</Label>
              <Input
                id="quiet-end"
                type="time"
                className="w-32"
                value={form.quietEnd}
                onChange={(e) => setForm({ ...form, quietEnd: e.target.value })}
              />
            </div>
          )}
          {!validQuiet && <p className="text-xs text-destructive">Elige dos horas distintas.</p>}
        </div>

        <Button onClick={save} disabled={!canEdit || !validQuiet || update.isPending}>
          Guardar
        </Button>
      </CardContent>
    </Card>
  );
}
