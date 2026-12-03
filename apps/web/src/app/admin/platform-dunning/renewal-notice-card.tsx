'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useRenewalNotices,
  useRenewalNoticeSettings,
  useRunRenewalNotices,
  useUpdateRenewalNoticeSettings,
} from '@/lib/admin/cobros-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

/**
 * Aviso de renovación a quien paga la suscripción a mano: unos días antes de
 * que venza lo pagado, un correo con lo que toca y cómo pagarlo. Junto a los
 * recordatorios de impago (que empiezan cuando ya ha vencido).
 */
export function RenewalNoticeCard() {
  const canEdit = useIsSuperadmin();
  const ask = useConfirm();
  const settings = useRenewalNoticeSettings();
  const notices = useRenewalNotices();
  const update = useUpdateRenewalNoticeSettings();
  const run = useRunRenewalNotices();
  const [enabled, setEnabled] = useState(false);
  const [days, setDays] = useState('7');

  useEffect(() => {
    if (!settings.data) return;
    setEnabled(settings.data.enabled);
    setDays(String(settings.data.daysBefore));
  }, [settings.data]);

  const n = Number(days);
  const daysError =
    days.trim() === ''
      ? 'Indica los días antes del vencimiento.'
      : !Number.isInteger(n) || n < 1 || n > 30
        ? 'Entre 1 y 30 días.'
        : null;
  const dirty =
    !!settings.data && (enabled !== settings.data.enabled || n !== settings.data.daysBefore);

  async function onSave() {
    if (daysError) return;
    if (enabled && !settings.data?.enabled) {
      const ok = await ask({
        title: 'Activar el aviso de renovación',
        description: `Cada día, a las 9:00, los tenants que pagan a mano y a los que les vence lo pagado en ${n} ${n === 1 ? 'día' : 'días'} o menos recibirán un correo con el importe y cómo pagar (uno por periodo).`,
        confirmLabel: 'Activar',
      });
      if (!ok) return;
    }
    try {
      await update.mutateAsync({ enabled, daysBefore: n });
      toast.success('Aviso de renovación guardado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function onRun() {
    const ok = await ask({
      title: 'Enviar ahora los avisos de renovación',
      description:
        'Se avisa ya a quien le toca hoy (aunque el aviso esté apagado). A quien ya se avisó de este periodo no se le vuelve a escribir.',
      confirmLabel: 'Enviar ahora',
    });
    if (!ok) return;
    try {
      const r = await run.mutateAsync();
      toast.success(
        r.sent + r.undelivered === 0
          ? 'No había nadie a quien avisar hoy.'
          : `Avisos enviados: ${r.sent}${r.undelivered ? ` · sin entregar: ${r.undelivered}` : ''}.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudieron enviar.');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Aviso de renovación (pago a mano)</CardTitle>
        <p className="text-sm text-muted-foreground">
          Antes de que venza lo pagado, un correo a quien paga a mano con la cuota que toca (con su
          cupón y el IVA) y cómo pagarla. No a quien paga por Stripe, SEPA o con la tarjeta
          guardada, ni a exentos, pruebas, suspendidos o bajas.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {settings.isError ? (
          <AdminError
            message="No se ha podido cargar el aviso de renovación."
            onRetry={() => void settings.refetch()}
          />
        ) : !settings.data ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={enabled}
                disabled={!canEdit}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              {enabled ? 'Activado' : 'Apagado'}
            </label>
            <div className="max-w-xs space-y-1.5">
              <Label htmlFor="renewal-days">Días antes del vencimiento</Label>
              <Input
                id="renewal-days"
                type="number"
                inputMode="numeric"
                min={1}
                max={30}
                value={days}
                disabled={!canEdit}
                aria-invalid={!!daysError}
                onChange={(e) => setDays(e.target.value)}
              />
              {daysError ? <p className="text-xs text-destructive">{daysError}</p> : null}
            </div>
            {canEdit ? (
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
                <Button variant="outline" onClick={() => void onRun()} disabled={run.isPending}>
                  {run.isPending ? 'Enviando…' : 'Enviar ahora'}
                </Button>
                <Button
                  onClick={() => void onSave()}
                  disabled={update.isPending || !dirty || !!daysError}
                >
                  {update.isPending ? 'Guardando…' : 'Guardar'}
                </Button>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Solo un superadmin puede cambiarlo o enviarlo.
              </p>
            )}
          </>
        )}

        <div className="space-y-2 border-t pt-3">
          <p className="text-sm font-medium">Últimos avisos</p>
          {notices.isError ? (
            <AdminError onRetry={() => void notices.refetch()} />
          ) : !notices.data ? (
            <Skeleton className="h-10 w-full" />
          ) : notices.data.length === 0 ? (
            <p className="text-xs text-muted-foreground">Aún no se ha enviado ninguno.</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {notices.data.slice(0, 10).map((r) => (
                <li
                  key={r.id}
                  className="flex flex-wrap items-baseline justify-between gap-x-3 border-t pt-1.5 first:border-t-0 first:pt-0"
                >
                  <span className="min-w-0 truncate">
                    {r.tenantName}
                    <span className="text-xs text-muted-foreground">
                      {' '}
                      · vence el {day(r.periodEnd)}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {formatEur(r.amount)} · {day(r.sentAt)} ·{' '}
                    {r.delivered > 0 ? (
                      `enviado a ${r.delivered}`
                    ) : (
                      <span className="text-red-600 dark:text-red-400">
                        no llegó{r.problem ? ` (${r.problem})` : ''}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted-foreground">
            Todos quedan también en Comunicación → Correos enviados.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
