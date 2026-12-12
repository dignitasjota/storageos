'use client';

import { ChevronDown, ChevronRight, Loader2, ShieldOff } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAdminImpersonationActivity,
  useAdminImpersonationLogs,
  useAdminSuperAdmins,
  useRevokeAllImpersonations,
  useRevokeImpersonation,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

/** Desde entonces cada acción lleva apuntada su sesión de soporte. */
const TRACKED_SINCE = new Date('2026-11-04T00:00:00Z');

function fmt(iso: string): string {
  return new Date(iso).toLocaleString('es-ES');
}

function SessionActivity({ id, createdAt }: { id: string; createdAt: string }) {
  const { data, isLoading, isError, refetch } = useAdminImpersonationActivity(id);
  if (isError) {
    // Un fallo no es «no se hizo nada».
    return (
      <div className="px-4 py-3">
        <AdminError onRetry={() => void refetch()} />
      </div>
    );
  }
  if (isLoading) {
    return (
      <div className="px-4 py-3 text-sm text-muted-foreground">
        <Loader2 className="inline size-4 animate-spin" /> Cargando actividad…
      </div>
    );
  }
  const items = data ?? [];
  const note = new Date(createdAt) < TRACKED_SINCE && (
    <p className="text-xs text-amber-700 dark:text-amber-400">
      Sesión anterior al 4 de noviembre de 2026: se muestra toda la actividad del negocio durante
      esa hora, no solo la del soporte.
    </p>
  );
  if (items.length === 0) {
    return (
      <div className="px-4 py-3 text-sm text-muted-foreground">
        {note}
        No se hizo ningún cambio durante esta sesión.
      </div>
    );
  }
  return (
    <div className="space-y-1 px-4 py-3">
      {note}
      {items.map((a) => (
        <div key={a.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="w-36 shrink-0 text-muted-foreground">{fmt(a.occurredAt)}</span>
          <Badge variant="outline" className="text-[10px]">
            {a.action}
          </Badge>
          <span className="text-muted-foreground">
            {a.entityType}
            {a.userName ? ` · ${a.userName}` : ''}
          </span>
        </div>
      ))}
    </div>
  );
}

export default function ImpersonationPage() {
  const confirm = useConfirm();
  const [superAdminId, setSuperAdminId] = useState<string | undefined>();
  const superAdmins = useAdminSuperAdmins();
  const logs = useAdminImpersonationLogs({ superAdminId });
  const { isLoading } = logs;
  const sessions = logs.data?.pages.flatMap((p) => p.items) ?? [];
  const revoke = useRevokeImpersonation();
  const revokeAll = useRevokeAllImpersonations();
  const isSuperadmin = useIsSuperadmin();
  const [open, setOpen] = useState<string | null>(null);

  async function onRevokeAll() {
    if (
      !(await confirm({
        title: isSuperadmin
          ? '¿Cortar todas las sesiones abiertas?'
          : '¿Cortar todas tus sesiones abiertas?',
        description:
          'Quien esté dentro de la cuenta de un negocio sale al momento. Las de la cuenta de demostración de los comerciales no se tocan.',
        confirmLabel: 'Cortar todas',
        destructive: true,
      }))
    )
      return;
    revokeAll.mutate(undefined, {
      onSuccess: ({ closed }) =>
        toast.success(
          closed === 0
            ? 'No había ninguna sesión que cortar.'
            : closed === 1
              ? '1 sesión cortada.'
              : `${closed} sesiones cortadas.`,
        ),
      onError: (err) => toast.error(err instanceof ApiError ? err.body.message : 'Error'),
    });
  }

  async function onRevoke(id: string, tenantName: string) {
    if (
      !(await confirm({
        title: `¿Revocar la sesión de impersonación de «${tenantName}»?`,
        destructive: true,
      }))
    )
      return;
    revoke.mutate(id, {
      onSuccess: () => toast.success('Sesión revocada.'),
      onError: (err) => toast.error(err instanceof ApiError ? err.body.message : 'Error'),
    });
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Impersonaciones</h1>
        <p className="text-sm text-muted-foreground">
          Sesiones en las que un super admin entró como un tenant. Despliega para ver lo que se hizo
          en cada una.
        </p>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-md border border-dashed bg-muted/30 px-4 py-3 text-sm">
        <span className="text-muted-foreground">
          Para <strong className="text-foreground">entrar como un tenant</strong>, abre su ficha y
          pulsa «Impersonar».
        </span>
        <Button asChild variant="outline" size="sm">
          <Link href="/admin/tenants">Ir a tenants</Link>
        </Button>
      </div>

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
          <CardTitle className="text-base">Sesiones</CardTitle>
          <Button
            variant="outline"
            size="sm"
            className="sm:ml-auto"
            disabled={revokeAll.isPending}
            onClick={() => void onRevokeAll()}
          >
            <ShieldOff className="mr-1.5 size-4" /> Cortar todas
          </Button>
          <Select
            value={superAdminId ?? 'all'}
            onValueChange={(v) => setSuperAdminId(v === 'all' ? undefined : v)}
          >
            <SelectTrigger className="w-56">
              <SelectValue placeholder="Todos los super admins" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos los super admins</SelectItem>
              {(superAdmins.data ?? []).map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {a.fullName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardHeader>
        <CardContent>
          {logs.isError && sessions.length === 0 ? (
            <AdminError onRetry={() => void logs.refetch()} />
          ) : isLoading ? (
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          ) : sessions.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No hay sesiones de impersonación registradas.
            </p>
          ) : (
            <div className="divide-y">
              {sessions.map((s) => {
                const isOpen = open === s.id;
                const isLive = !s.revokedAt && new Date(s.expiresAt) > new Date();
                return (
                  <div key={s.id}>
                    <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                      <button
                        type="button"
                        onClick={() => setOpen(isOpen ? null : s.id)}
                        aria-expanded={isOpen}
                        className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 py-3 text-left text-sm hover:bg-accent/30 sm:flex-nowrap"
                      >
                        {isOpen ? (
                          <ChevronDown className="size-4 shrink-0" />
                        ) : (
                          <ChevronRight className="size-4 shrink-0" />
                        )}
                        <span className="shrink-0 text-muted-foreground sm:w-40">
                          {fmt(s.createdAt)}
                        </span>
                        <span className="font-medium">{s.superAdminName ?? s.superAdminEmail}</span>
                        <span className="text-muted-foreground">→ {s.tenantName}</span>
                        <span className="w-full min-w-0 truncate text-xs text-muted-foreground sm:ml-auto sm:w-auto">
                          {s.reason}
                        </span>
                        {s.actionsCount > 0 && (
                          <Badge variant="secondary" className="text-[10px]">
                            {s.actionsCount === 1 ? '1 acción' : `${s.actionsCount} acciones`}
                          </Badge>
                        )}
                        {s.readOnly && (
                          <Badge variant="outline" className="text-[10px]">
                            solo lectura
                          </Badge>
                        )}
                        {s.revokedAt && (
                          <Badge variant="secondary" className="text-[10px]">
                            revocada
                          </Badge>
                        )}
                      </button>
                      {isLive && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="shrink-0"
                          disabled={revoke.isPending}
                          onClick={() => onRevoke(s.id, s.tenantName)}
                        >
                          <ShieldOff className="mr-1.5 size-4" /> Revocar
                        </Button>
                      )}
                    </div>
                    {isOpen && <SessionActivity id={s.id} createdAt={s.createdAt} />}
                  </div>
                );
              })}
            </div>
          )}
          {logs.hasNextPage && (
            <div className="pt-3 text-center">
              <Button
                variant="outline"
                size="sm"
                disabled={logs.isFetchingNextPage}
                onClick={() => void logs.fetchNextPage()}
              >
                Cargar más
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
