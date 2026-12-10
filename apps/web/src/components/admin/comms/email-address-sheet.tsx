'use client';

import {
  BREVO_UNBLOCK_LABELS,
  RESEND_SUPPRESSION_NOTE,
  emailProviderLabel,
  type PlatformEmailAddressUserDto,
} from '@storageos/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2, ShieldOff, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { EmailRow } from '@/components/admin/platform-email-log';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { useEmailAddress, useUnblockEmailAddress } from '@/lib/admin/email-health-hooks';
import { useAdminEmailLog } from '@/lib/admin/hooks';
import { useChangeUserEmail } from '@/lib/admin/tenant-lifecycle-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatDateTime } from '@/lib/format';

const ROLE_LABELS: Record<string, string> = {
  owner: 'Propietario',
  manager: 'Gestor',
  staff: 'Personal',
  readonly: 'Solo lectura',
};

/**
 * Ficha de una dirección de correo: todos sus correos de la plataforma, si
 * está bloqueada y por qué (y desbloquearla, también en Brevo), si está de
 * baja de las novedades, la errata probable y corregir el email del usuario.
 */
export function EmailAddressSheet({
  email,
  onClose,
}: {
  email: string | null;
  onClose: () => void;
}) {
  return (
    <Sheet open={!!email} onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
        {email && <AddressBody email={email} />}
      </SheetContent>
    </Sheet>
  );
}

function AddressBody({ email }: { email: string }) {
  const address = useEmailAddress(email);
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const unblock = useUnblockEmailAddress();
  const log = useAdminEmailLog({ recipient: email });
  const rows = useMemo(() => log.data?.pages.flatMap((p) => p.items) ?? [], [log.data]);
  const a = address.data;

  return (
    <div className="space-y-5">
      <SheetHeader className="pr-8 text-left">
        <SheetTitle className="break-all">{email}</SheetTitle>
        <SheetDescription>Ficha de la dirección en los correos de la plataforma.</SheetDescription>
      </SheetHeader>

      {address.isLoading ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : address.isError || !a ? (
        <p className="text-sm text-destructive">
          {address.error instanceof ApiError
            ? address.error.body.message
            : 'No se ha podido cargar la ficha.'}{' '}
          <button type="button" className="underline" onClick={() => void address.refetch()}>
            Reintentar
          </button>
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {a.blocked && (
              <Badge
                variant="outline"
                className="bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300"
              >
                Bloqueada
              </Badge>
            )}
            {a.newsOptOut && <Badge variant="outline">De baja de las novedades</Badge>}
            {a.users.some((u) => u.role === 'owner') && (
              <Badge variant="outline">Propietario</Badge>
            )}
            {!a.blocked && !a.newsOptOut && (
              <Badge
                variant="outline"
                className="bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300"
              >
                Recibe todo
              </Badge>
            )}
          </div>

          <p className="text-sm text-muted-foreground">
            {a.counts.total === 0
              ? 'No hay correos guardados de esta dirección.'
              : `${a.counts.total} correos · ${a.counts.delivered} entregados · ${a.counts.bounced} rebotados · ${a.counts.failed} fallidos · ${a.counts.suppressed} no enviados por el bloqueo${a.counts.complained ? ` · ${a.counts.complained} marcados como spam` : ''}${a.counts.lastAt ? ` · el último, ${formatDateTime(a.counts.lastAt)}` : ''}`}
          </p>

          {a.suggestion && (
            <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              <Sparkles className="mt-0.5 size-4 shrink-0" />
              <p>
                Parece una errata: ¿quería decir{' '}
                <strong className="break-all">{a.suggestion}</strong>?
                {a.users.length > 0
                  ? ' Corrige el email del usuario más abajo.'
                  : ' Puedes reenviar sus correos a esa dirección.'}
              </p>
            </div>
          )}

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Bloqueo</h3>
            {a.blocked ? (
              <div className="space-y-2 rounded-md border px-3 py-2 text-sm">
                <p>
                  No recibe nada de la plataforma ni de ningún tenant:{' '}
                  <strong>{a.blocked.reasonLabel.toLowerCase()}</strong>
                  {a.blocked.provider
                    ? ` (aviso de ${emailProviderLabel(a.blocked.provider)})`
                    : ''}{' '}
                  desde el {formatDate(a.blocked.createdAt)}.
                </p>
                {a.blocked.detail && (
                  <p className="break-words text-xs text-muted-foreground">{a.blocked.detail}</p>
                )}
                {canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={unblock.isPending}
                    onClick={async () => {
                      if (
                        !(await confirm({
                          title: `¿Desbloquear ${a.email}?`,
                          description:
                            'Vuelve a recibir correos. Se quita también del bloqueo de Brevo. Hazlo solo si el buzón ya funciona: otro rebote la vuelve a bloquear.',
                        }))
                      )
                        return;
                      try {
                        const res = await unblock.mutateAsync(a.email);
                        toast.success(`Desbloqueada. ${BREVO_UNBLOCK_LABELS[res.brevo]}`);
                        if (a.blocked?.provider === 'resend') {
                          toast.warning(RESEND_SUPPRESSION_NOTE, { duration: 10_000 });
                        }
                      } catch (err) {
                        toast.error(
                          err instanceof ApiError
                            ? err.body.message
                            : 'No se ha podido desbloquear.',
                        );
                      }
                    }}
                  >
                    <ShieldOff className="mr-1 size-3.5" /> Desbloquear (también en Brevo)
                  </Button>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No está bloqueada.</p>
            )}
            {a.tenantSuppressions.map((s) => (
              <p key={s.id} className="text-sm text-muted-foreground">
                No recibe comunicaciones comerciales de{' '}
                {s.tenantId ? (
                  <Link
                    href={`/admin/tenants/${s.tenantId}`}
                    className="text-primary hover:underline"
                  >
                    {s.tenantName ?? 'un tenant'}
                  </Link>
                ) : (
                  'la plataforma'
                )}{' '}
                ({s.reasonLabel.toLowerCase()}, {formatDate(s.createdAt)}). Es su decisión: no se
                quita desde aquí.
              </p>
            ))}
          </section>

          <section className="space-y-1">
            <h3 className="text-sm font-semibold">Novedades y ofertas de TrasterOS</h3>
            {a.newsOptOut ? (
              <p className="text-sm text-muted-foreground">
                De baja desde el {formatDate(a.newsOptOut.optedOutAt)}:{' '}
                {a.newsOptOut.sourceLabel.toLowerCase()}.{' '}
                {a.newsOptOut.source === 'spam_complaint'
                  ? 'Vino de una queja de spam: solo puede volver a darse de alta el propio usuario desde su perfil.'
                  : 'Se deshace en la ficha del tenant (Usuarios) o desde el perfil del usuario.'}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Recibe las novedades y ofertas.</p>
            )}
          </section>

          {(a.users.length > 0 || a.billingTenants.length > 0) && (
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">De quién es</h3>
              <ul className="divide-y rounded-md border">
                {a.users.map((u) => (
                  <UserItem
                    key={u.id}
                    user={u}
                    suggestion={a.suggestion}
                    canEdit={canEdit}
                    email={a.email}
                  />
                ))}
                {a.billingTenants.map((b) => (
                  <li key={b.tenantId} className="px-3 py-2 text-sm">
                    Email de facturación de{' '}
                    <Link
                      href={`/admin/tenants/${b.tenantId}`}
                      className="text-primary hover:underline"
                    >
                      {b.tenantName}
                    </Link>{' '}
                    <span className="text-xs text-muted-foreground">
                      (se cambia en la ficha del tenant, «Editar»)
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Sus correos</h3>
        {log.isLoading ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : log.isError ? (
          <p className="text-sm text-destructive">
            No se han podido cargar sus correos.{' '}
            <button type="button" className="underline" onClick={() => void log.refetch()}>
              Reintentar
            </button>
          </p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Ninguno guardado.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {rows.map((r) => (
              <EmailRow key={r.id} row={r} showTenant />
            ))}
          </ul>
        )}
        {log.hasNextPage && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void log.fetchNextPage()}
            disabled={log.isFetchingNextPage}
          >
            {log.isFetchingNextPage ? 'Cargando…' : 'Cargar más'}
          </Button>
        )}
      </section>
    </div>
  );
}

function UserItem({
  user: u,
  suggestion,
  canEdit,
  email,
}: {
  user: PlatformEmailAddressUserDto;
  suggestion: string | null;
  canEdit: boolean;
  email: string;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <li className="space-y-1 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{u.fullName}</span>
        <span className="text-xs text-muted-foreground">
          {ROLE_LABELS[u.role] ?? u.role} de{' '}
          <Link href={`/admin/tenants/${u.tenantId}`} className="text-primary hover:underline">
            {u.tenantName}
          </Link>
          {!u.isActive ? ' · desactivado' : ''}
          {!u.emailVerified ? ' · sin verificar' : ''}
        </span>
      </div>
      {canEdit && (
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          Corregir su email
        </Button>
      )}
      {editing && (
        <ChangeEmailDialog
          user={u}
          current={email}
          suggestion={suggestion}
          onClose={() => setEditing(false)}
        />
      )}
    </li>
  );
}

function ChangeEmailDialog({
  user,
  current,
  suggestion,
  onClose,
}: {
  user: PlatformEmailAddressUserDto;
  current: string;
  suggestion: string | null;
  onClose: () => void;
}) {
  const change = useChangeUserEmail(user.tenantId);
  const qc = useQueryClient();
  const [value, setValue] = useState(suggestion ?? current);
  const [reason, setReason] = useState(
    suggestion ? 'Errata en el email: los correos rebotaban.' : '',
  );
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) && reason.trim().length >= 3;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Corregir el email de {user.fullName}</DialogTitle>
          <DialogDescription>
            Cierra sus sesiones y le manda la verificación al email nuevo. Al antiguo le llega un
            aviso del cambio.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="new-email">Email nuevo</Label>
            <Input
              id="new-email"
              type="email"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="text-base sm:text-sm"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="change-reason">Motivo</Label>
            <Textarea
              id="change-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              className="text-base sm:text-sm"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={!valid || change.isPending}
            onClick={async () => {
              try {
                await change.mutateAsync({
                  userId: user.id,
                  email: value.trim(),
                  reason: reason.trim(),
                });
                void qc.invalidateQueries({ queryKey: ['admin', 'email-log', 'address'] });
                toast.success('Email cambiado. Le hemos enviado la verificación.');
                onClose();
              } catch (err) {
                toast.error(
                  err instanceof ApiError ? err.body.message : 'No se ha podido cambiar.',
                );
              }
            }}
          >
            Cambiar el email
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
