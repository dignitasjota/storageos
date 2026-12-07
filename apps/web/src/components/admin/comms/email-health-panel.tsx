'use client';

import {
  EMAIL_HEALTH_METRIC_LABELS,
  emailHealthAlertText,
  formatHealthRate,
  type EmailHealthMetric,
  type EmailHealthThresholds,
  type PlatformEmailHealthRowDto,
} from '@storageos/shared';
import { AlertTriangle, CheckCircle2, Loader2, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useEmailHealth, useUpdateEmailHealthSettings } from '@/lib/admin/email-health-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import { cn } from '@/lib/utils';

const METRICS: {
  key: EmailHealthMetric;
  rate: keyof PlatformEmailHealthRowDto;
  count: keyof PlatformEmailHealthRowDto;
  threshold: keyof EmailHealthThresholds;
  title: string;
  help: string;
}[] = [
  {
    key: 'bounce',
    rate: 'bounceRate',
    count: 'bounced',
    threshold: 'bouncePct',
    title: 'Rebotes',
    help: 'El buzón no existe o no los acepta.',
  },
  {
    key: 'complaint',
    rate: 'complaintRate',
    count: 'complained',
    threshold: 'complaintPct',
    title: 'Quejas de spam',
    help: 'El destinatario lo marcó como spam.',
  },
  {
    key: 'failure',
    rate: 'failureRate',
    count: 'failed',
    threshold: 'failurePct',
    title: 'Fallos',
    help: 'El proveedor no lo aceptó (después de reintentar).',
  },
];

/**
 * Salud de la entrega: rebotes, quejas y fallos de 30 días frente a sus
 * umbrales, en total, por proveedor y por tipo de correo, y los correos de
 * los tenants (comparten la cuenta de envío).
 */
export function EmailHealthPanel({ onOpenKind }: { onOpenKind?: (kind: string) => void }) {
  const health = useEmailHealth();
  const canEdit = useIsSuperadmin();
  const [editing, setEditing] = useState(false);
  if (health.isLoading) return <Loader2 className="size-5 animate-spin text-muted-foreground" />;
  if (health.isError || !health.data) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-md border bg-card px-4 py-6 text-sm">
        <p className="text-destructive">No se ha podido cargar la salud de la entrega.</p>
        <Button size="sm" variant="outline" onClick={() => void health.refetch()}>
          Reintentar
        </Button>
      </div>
    );
  }
  const h = health.data;
  const t = h.thresholds;
  return (
    <div className="space-y-4">
      {h.alerts.length > 0 ? (
        <div
          role="alert"
          className="space-y-1.5 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
        >
          <p className="flex items-center gap-2 font-medium">
            <AlertTriangle className="size-4 shrink-0" />
            {h.alerts.length === 1
              ? 'Una tasa pasa de su umbral (sale en «Hoy»)'
              : `${h.alerts.length} tasas pasan de su umbral (salen en «Hoy»)`}
          </p>
          <ul className="ml-6 list-disc space-y-0.5">
            {h.alerts.map((a) => (
              <li key={a.key}>{emailHealthAlertText(a)}</li>
            ))}
          </ul>
          <p className="text-xs">
            La cuenta de envío es la misma para la plataforma y todos los tenants: si sigue así,
            Brevo o Resend pueden frenar los envíos de todos. Mira «Direcciones con problemas» y los
            tipos de correo de abajo.
          </p>
        </div>
      ) : (
        <p className="flex items-center gap-2 rounded-md border bg-card px-4 py-3 text-sm">
          <CheckCircle2 className="size-4 shrink-0 text-green-600" />
          Todo dentro de los umbrales en los últimos {h.windowDays} días.
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        {METRICS.map((m) => {
          const rate = h.platform[m.rate] as number | null;
          const over = h.platform.over.includes(m.key);
          return (
            <Card key={m.key} className={cn(over && 'border-red-300 dark:border-red-900')}>
              <CardContent className="space-y-1 p-4">
                <p className="text-xs text-muted-foreground">{m.title}</p>
                <p
                  className={cn(
                    'text-2xl font-semibold tabular-nums',
                    over && 'text-red-600 dark:text-red-400',
                  )}
                >
                  {formatHealthRate(rate)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {h.platform[m.count] as number} de {h.platform.sent} correos · umbral{' '}
                  {formatHealthRate(t[m.threshold])}
                </p>
                <p className="text-xs text-muted-foreground">{m.help}</p>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div>
            <CardTitle className="text-base">Por proveedor</CardTitle>
            <p className="text-xs text-muted-foreground">
              Desde el {formatDate(h.since)}. Los bloqueados no cuentan: no llegan a salir.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              Umbrales: rebotes {formatHealthRate(t.bouncePct)} · quejas{' '}
              {formatHealthRate(t.complaintPct)} · fallos {formatHealthRate(t.failurePct)} · desde{' '}
              {t.minVolume} correos
            </span>
            {canEdit && (
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Settings2 className="mr-1 size-3.5" /> Cambiar umbrales
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <HealthTable
            rows={[h.platform, ...h.byProvider]}
            firstHeader="Correos de la plataforma"
          />
          <div className="mt-4">
            <HealthTable
              rows={[h.tenants, ...h.tenantsByProvider]}
              firstHeader="Correos de los tenants a sus inquilinos"
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Por tipo de correo</CardTitle>
          <p className="text-xs text-muted-foreground">
            Los tipos no avisan en «Hoy» (con pocos correos un solo rebote dispara la tasa), pero se
            marcan en rojo si pasan del umbral con el volumen mínimo.
          </p>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <HealthTable rows={h.byKind} firstHeader="Tipo" onOpen={onOpenKind} />
        </CardContent>
      </Card>

      {editing && <ThresholdsDialog current={t} onClose={() => setEditing(false)} />}
    </div>
  );
}

function HealthTable({
  rows,
  firstHeader,
  onOpen,
}: {
  rows: PlatformEmailHealthRowDto[];
  firstHeader: string;
  onOpen?: ((kind: string) => void) | undefined;
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">Sin correos en el periodo.</p>;
  }
  return (
    <table className="w-full min-w-[560px] text-sm">
      <thead className="text-left text-xs text-muted-foreground">
        <tr>
          <th className="py-1.5 pr-3 font-medium">{firstHeader}</th>
          <th className="py-1.5 pr-3 text-right font-medium">Salieron</th>
          <th className="py-1.5 pr-3 text-right font-medium">Rebotes</th>
          <th className="py-1.5 pr-3 text-right font-medium">Quejas</th>
          <th className="py-1.5 pr-3 text-right font-medium">Fallos</th>
          <th className="py-1.5 text-right font-medium">Bloqueados</th>
        </tr>
      </thead>
      <tbody className="divide-y">
        {rows.map((r, i) => {
          const kind = r.scope === 'kind' ? r.key.slice('kind:'.length) : null;
          return (
            <tr key={r.key} className={cn(i === 0 && r.scope !== 'kind' && 'font-medium')}>
              <td className="py-1.5 pr-3">
                {kind && onOpen ? (
                  <button
                    type="button"
                    className="text-left text-primary hover:underline"
                    onClick={() => onOpen(kind)}
                  >
                    {r.label}
                  </button>
                ) : i === 0 && r.scope !== 'kind' ? (
                  // La primera fila es el total del grupo (su nombre ya está en la cabecera).
                  'Total'
                ) : (
                  r.label.replace(/^Correos de los tenants · /, '')
                )}
                {r.over.length > 0 && (
                  <Badge
                    variant="outline"
                    className="ml-2 bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300"
                  >
                    {r.over.map((m) => EMAIL_HEALTH_METRIC_LABELS[m]).join(', ')}
                  </Badge>
                )}
              </td>
              <td className="py-1.5 pr-3 text-right tabular-nums">{r.sent}</td>
              <RateCell count={r.bounced} rate={r.bounceRate} over={r.over.includes('bounce')} />
              <RateCell
                count={r.complained}
                rate={r.complaintRate}
                over={r.over.includes('complaint')}
              />
              <RateCell count={r.failed} rate={r.failureRate} over={r.over.includes('failure')} />
              <td className="py-1.5 text-right tabular-nums">{r.suppressed}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function RateCell({ count, rate, over }: { count: number; rate: number | null; over: boolean }) {
  return (
    <td
      className={cn(
        'py-1.5 pr-3 text-right tabular-nums',
        over && 'font-medium text-red-600 dark:text-red-400',
      )}
    >
      {count}
      {rate !== null && count > 0 && (
        <span className="ml-1 text-xs text-muted-foreground">({formatHealthRate(rate)})</span>
      )}
    </td>
  );
}

function ThresholdsDialog({
  current,
  onClose,
}: {
  current: EmailHealthThresholds;
  onClose: () => void;
}) {
  const update = useUpdateEmailHealthSettings();
  const [form, setForm] = useState({
    bouncePct: String(current.bouncePct).replace('.', ','),
    complaintPct: String(current.complaintPct).replace('.', ','),
    failurePct: String(current.failurePct).replace('.', ','),
    minVolume: String(current.minVolume),
  });
  const num = (v: string) => Number(v.replace(',', '.'));
  const values = {
    bouncePct: num(form.bouncePct),
    complaintPct: num(form.complaintPct),
    failurePct: num(form.failurePct),
    minVolume: Math.round(num(form.minVolume)),
  };
  const valid =
    [values.bouncePct, values.complaintPct, values.failurePct].every(
      (v) => Number.isFinite(v) && v > 0 && v <= 100,
    ) &&
    Number.isFinite(values.minVolume) &&
    values.minVolume >= 1;
  const field = (key: keyof typeof form, label: string, suffix: string) => (
    <div className="space-y-1">
      <Label htmlFor={`health-${key}`}>{label}</Label>
      <div className="flex items-center gap-2">
        <Input
          id={`health-${key}`}
          inputMode="decimal"
          value={form[key]}
          onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
          className="w-28 text-base sm:text-sm"
        />
        <span className="text-sm text-muted-foreground">{suffix}</span>
      </div>
    </div>
  );
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Umbrales de la salud de la entrega</DialogTitle>
          <DialogDescription>
            Si una tasa de los últimos 30 días pasa de su umbral, sale un aviso en «Hoy». Google y
            Yahoo piden menos de un 0,3 % de quejas.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {field('bouncePct', 'Rebotes', '%')}
          {field('complaintPct', 'Quejas de spam', '%')}
          {field('failurePct', 'Fallos', '%')}
          {field('minVolume', 'Avisar a partir de', 'correos')}
        </div>
        {!valid && (
          <p className="text-sm text-destructive">
            Los porcentajes van de más de 0 a 100 y el mínimo de correos es 1.
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={!valid || update.isPending}
            onClick={async () => {
              try {
                await update.mutateAsync(values);
                toast.success('Umbrales guardados.');
                onClose();
              } catch (err) {
                toast.error(
                  err instanceof ApiError ? err.body.message : 'No se han podido guardar.',
                );
              }
            }}
          >
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
