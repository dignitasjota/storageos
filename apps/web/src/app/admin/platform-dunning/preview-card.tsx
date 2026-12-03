'use client';

import { CalendarClock, Eye, Mail, MailWarning, PauseCircle, RefreshCw } from 'lucide-react';
import Link from 'next/link';

import type { DunningPreviewTenantDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useDunningPreview } from '@/lib/admin/dunning-hooks';
import { formatDate, formatEur } from '@/lib/format';

function Group({
  title,
  icon,
  items,
  tone,
  extra,
}: {
  title: string;
  icon: React.ReactNode;
  items: (DunningPreviewTenantDto & { promiseUntil?: string })[];
  tone: 'amber' | 'red' | 'sky';
  extra?: (i: DunningPreviewTenantDto & { promiseUntil?: string }) => React.ReactNode;
}) {
  const tones = {
    amber: 'text-amber-700 dark:text-amber-400',
    red: 'text-red-700 dark:text-red-400',
    sky: 'text-sky-700 dark:text-sky-400',
  };
  return (
    <details className="group rounded-md border" open={items.length > 0 && items.length <= 5}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2">
        <span className={`flex items-center gap-2 text-sm font-medium ${tones[tone]}`}>
          {icon}
          {title}
        </span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-semibold tabular-nums">
          {items.length}
        </span>
      </summary>
      {items.length === 0 ? (
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">Nadie.</p>
      ) : (
        <ul className="divide-y border-t">
          {items.map((i) => (
            <li key={i.tenantId} className="space-y-0.5 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <Link
                  href={`/admin/tenants/${i.tenantId}?tab=payments`}
                  className="font-medium hover:underline"
                >
                  {i.tenantName}
                </Link>
                <span className="tabular-nums">{formatEur(i.amount)}</span>
              </div>
              <p className="text-xs text-muted-foreground">{i.reason}</p>
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                {i.recipients === 0 ? (
                  <span className="flex items-center gap-1 text-red-700 dark:text-red-400">
                    <MailWarning className="size-3" /> No le llegaría: sin dirección o bloqueada
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-muted-foreground">
                    <Mail className="size-3" /> {i.recipients}{' '}
                    {i.recipients === 1 ? 'dirección' : 'direcciones'}
                  </span>
                )}
                {i.willMarkPastDue && (
                  <span className="text-muted-foreground">Pasará a «pago pendiente» antes</span>
                )}
                {extra?.(i)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/**
 * Vista previa: lo que haría hoy la revisión diaria, sin enviar ni suspender
 * nada (la misma decisión que la tarea). Con el escalado apagado, lo que
 * pasaría si se activara hoy.
 */
export function DunningPreviewCard() {
  const preview = useDunningPreview();
  const p = preview.data;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 pb-2">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <Eye className="size-4" aria-hidden /> Qué pasaría hoy
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            {p
              ? p.enabled
                ? `Lo que haría la revisión de hoy (${formatDate(p.date)}), sin enviar nada.`
                : 'Los recordatorios están desactivados: esto es lo que pasaría si los activaras hoy.'
              : 'Sin enviar nada.'}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void preview.refetch()}
          disabled={preview.isFetching}
          aria-label="Actualizar la vista previa"
        >
          <RefreshCw className={`size-4 ${preview.isFetching ? 'animate-spin' : ''}`} />
        </Button>
      </CardHeader>
      <CardContent className="space-y-2">
        {preview.isError ? (
          <AdminError
            message="No se ha podido calcular la vista previa."
            onRetry={() => void preview.refetch()}
          />
        ) : !p ? (
          <Skeleton className="h-32 w-full" />
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 text-center">
              {[
                { label: 'Primer recordatorio', n: p.reminder1.length },
                { label: 'Segundo recordatorio', n: p.reminder2.length },
                { label: 'Se suspenderían', n: p.suspend.length },
              ].map((x) => (
                <div key={x.label} className="rounded-md bg-muted/60 px-2 py-2">
                  <p className="text-xl font-semibold tabular-nums">{x.n}</p>
                  <p className="text-xs text-muted-foreground">{x.label}</p>
                </div>
              ))}
            </div>
            <Group
              title="Recibirían el primer recordatorio"
              icon={<Mail className="size-4" />}
              items={p.reminder1}
              tone="amber"
            />
            <Group
              title="Recibirían el segundo recordatorio"
              icon={<Mail className="size-4" />}
              items={p.reminder2}
              tone="amber"
              extra={(i) =>
                i.suspendOn ? (
                  <span className="text-muted-foreground">
                    Suspensión prevista el {formatDate(i.suspendOn)}
                  </span>
                ) : null
              }
            />
            <Group
              title="Se suspenderían"
              icon={<CalendarClock className="size-4" />}
              items={p.suspend}
              tone="red"
            />
            {p.paused.length > 0 && (
              <Group
                title="Con promesa de pago (hoy no se les reclama)"
                icon={<PauseCircle className="size-4" />}
                items={p.paused}
                tone="sky"
                extra={(i) =>
                  i.promiseUntil ? (
                    <span className="text-sky-700 dark:text-sky-400">
                      Hasta el {formatDate(i.promiseUntil)}
                    </span>
                  ) : null
                }
              />
            )}
            <p className="text-xs text-muted-foreground">
              {p.waiting > 0 &&
                `${p.waiting} ${p.waiting === 1 ? 'tenant con impago espera' : 'tenants con impago esperan'} a su siguiente paso. `}
              {p.addonsToSuspend > 0 &&
                `Se suspenderían ${p.addonsToSuspend} ${p.addonsToSuspend === 1 ? 'extra' : 'extras'} sin pagar.`}
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
