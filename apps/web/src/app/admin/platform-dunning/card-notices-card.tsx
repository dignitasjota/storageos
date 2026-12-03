'use client';

import { REDSYS_CARD_NOTICE_LABELS } from '@storageos/shared';
import Link from 'next/link';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import {
  usePlatformRedsysCardNotices,
  useRunPlatformRedsysCardNotices,
  useUpdatePlatformRedsysCardNotices,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

/**
 * Avisos al tenant del cobro automático con la tarjeta guardada en el TPV:
 * correo al primer rechazo de cada cuota y 30 días antes de que caduque la
 * tarjeta (y al caducar). Junto a los recordatorios de impago, que empiezan
 * cuando ya no quedan intentos.
 */
export function CardNoticesCard() {
  const canEdit = useIsSuperadmin();
  const ask = useConfirm();
  const notices = usePlatformRedsysCardNotices();
  const update = useUpdatePlatformRedsysCardNotices();
  const run = useRunPlatformRedsysCardNotices();

  async function toggle(enabled: boolean) {
    if (!enabled) {
      const ok = await ask({
        title: 'Apagar los avisos del cobro con tarjeta',
        description:
          'Los tenants que se cobran solos con su tarjeta no sabrán que el banco la ha rechazado hasta el recordatorio de impago, ni que su tarjeta va a caducar.',
        confirmLabel: 'Apagar',
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      await update.mutateAsync(enabled);
      toast.success(enabled ? 'Avisos activados.' : 'Avisos apagados.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function onRun() {
    try {
      const res = await run.mutateAsync();
      const total = res.expiring + res.expired;
      toast.success(
        total === 0
          ? 'Ninguna tarjeta nueva por caducar.'
          : `Avisos enviados: ${res.expiring} por caducar, ${res.expired} caducadas.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo comprobar.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Avisos del cobro automático con tarjeta</CardTitle>
        <CardDescription>
          A los tenants que se cobran solos con la tarjeta guardada en el{' '}
          <Link href="/admin/platform-redsys" className="underline">
            TPV Redsys
          </Link>
          : un correo al primer rechazo de cada cuota (con el motivo y el día del reintento) y otro
          30 días antes de que caduque su tarjeta (y al caducar), una vez por tarjeta. En su
          Suscripción ven además un aviso mientras la tarjeta esté por caducar o caducada.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {notices.isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : notices.isError || !notices.data ? (
          <AdminError
            message="No se pudieron cargar los avisos."
            onRetry={() => void notices.refetch()}
          />
        ) : (
          <>
            <label className="flex items-center gap-2">
              <Checkbox
                checked={notices.data.enabled}
                onCheckedChange={(v) => void toggle(v === true)}
                disabled={!canEdit || update.isPending}
              />
              Enviar estos avisos
            </label>
            {canEdit ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!notices.data.enabled || run.isPending}
                onClick={() => void onRun()}
              >
                Comprobar ahora las tarjetas que caducan
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                Solo un super admin puede cambiar estos avisos.
              </p>
            )}
            <div>
              <p className="mb-1 font-medium">Últimos avisos</p>
              {notices.data.recent.length === 0 ? (
                <p className="text-muted-foreground">Todavía no se ha enviado ninguno.</p>
              ) : (
                <ul className="divide-y">
                  {notices.data.recent.map((n) => (
                    <li key={n.id} className="flex flex-col gap-0.5 py-2 sm:flex-row sm:gap-3">
                      <Link
                        href={`/admin/tenants/${n.tenantId}?tab=payments`}
                        className="font-medium hover:underline sm:w-48 sm:shrink-0"
                      >
                        {n.tenantName}
                      </Link>
                      <span className="min-w-0 flex-1">
                        {REDSYS_CARD_NOTICE_LABELS[n.kind]}
                        {n.detail ? (
                          <span className="text-muted-foreground"> · {n.detail}</span>
                        ) : null}
                        {n.recipients === 0 || n.problem ? (
                          <span className="block text-xs text-destructive">
                            {n.recipients === 0
                              ? 'No tiene a quién enviarlo.'
                              : `No llegó a todos: ${n.problem}`}
                          </span>
                        ) : null}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {formatDateTime(n.sentAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
