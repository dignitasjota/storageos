'use client';

import {
  CreateSuperAdminSchema,
  SUPER_ADMIN_ROLE_HELP,
  SUPER_ADMIN_ROLE_LABELS,
  type SuperAdminDto,
  type SuperAdminRoleValue,
} from '@storageos/shared';
import { MoreHorizontal } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import {
  ResetTwoFactorDialog,
  toastEmailResult,
  useAccountActions,
} from '@/components/admin/super-admins/account-actions';
import { StateBadge } from '@/components/admin/super-admins/account-badges';
import { DeactivateAccountDialog } from '@/components/admin/super-admins/deactivate-account-dialog';
import { EditAccountDialog } from '@/components/admin/super-admins/edit-account-dialog';
import { EmailTypoHint } from '@/components/email-typo-hint';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { useAdminMe, useAdminSuperAdmins, useCreateSuperAdmin } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const errorMessage = (err: unknown) => (err instanceof ApiError ? err.body.message : 'Error');
const ROLE_OPTIONS = ['support', 'superadmin'] as const;

/** Se monta al abrir: al cerrar no queda nada escrito. */
function NewAccountDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateSuperAdmin();
  const [form, setForm] = useState({
    email: '',
    fullName: '',
    password: '',
    actorPassword: '',
    role: 'support' as SuperAdminRoleValue,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = CreateSuperAdminSchema.safeParse({
      email: form.email,
      fullName: form.fullName,
      ...(form.password ? { password: form.password } : {}),
      role: form.role,
      actorPassword: form.actorPassword,
    });
    if (!parsed.success) {
      const text: Record<string, string> = {
        fullName: 'Escribe el nombre (de 2 a 120 caracteres).',
        email: 'Ese email no es válido.',
        password: 'La contraseña necesita 12 caracteres o más.',
      };
      setErrors(
        Object.fromEntries(
          parsed.error.issues.map((i) => [String(i.path[0]), text[String(i.path[0])] ?? i.message]),
        ),
      );
      return;
    }
    if (!form.actorPassword) {
      setErrors({ actorPassword: 'Escribe tu contraseña para confirmarlo.' });
      return;
    }
    setErrors({});
    try {
      const result = await create.mutateAsync(parsed.data);
      if (!parsed.data.password) toastEmailResult('Invitación creada.', result);
      else if (result.emailSent) {
        toast.success('Cuenta creada. Dale tú la contraseña: en el correo no va.');
      } else toast.warning('Cuenta creada, pero el correo de aviso no ha salido.');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const fieldError = (name: string) =>
    errors[name] ? (
      <p role="alert" className="text-xs text-destructive">
        {errors[name]}
      </p>
    ) : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Nueva cuenta del panel</DialogTitle>
          <DialogDescription>
            Le enviamos una invitación que caduca en 7 días; la cuenta se activa cuando elija su
            contraseña. Si prefieres dársela tú, escríbela aquí y quedará activa ya.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="new-fullName">Nombre completo</Label>
            <Input
              id="new-fullName"
              value={form.fullName}
              onChange={(e) => setForm((f) => ({ ...f, fullName: e.target.value }))}
            />
            {fieldError('fullName')}
          </div>
          <div className="space-y-1">
            <Label htmlFor="new-email">Email</Label>
            <Input
              id="new-email"
              type="email"
              value={form.email}
              onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
            />
            <EmailTypoHint
              value={form.email}
              onAccept={(email) => setForm((f) => ({ ...f, email }))}
            />
            {fieldError('email')}
          </div>
          <div className="space-y-1">
            <Label htmlFor="new-password">Contraseña (opcional, mínimo 12)</Label>
            <Input
              id="new-password"
              type="password"
              autoComplete="new-password"
              value={form.password}
              onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
            />
            {fieldError('password')}
          </div>
          <div className="space-y-1">
            <Label htmlFor="new-role">Rol</Label>
            <select
              id="new-role"
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              value={form.role}
              onChange={(e) =>
                setForm((f) => ({ ...f, role: e.target.value as SuperAdminRoleValue }))
              }
            >
              {ROLE_OPTIONS.map((role) => (
                <option key={role} value={role}>
                  {SUPER_ADMIN_ROLE_LABELS[role]}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">{SUPER_ADMIN_ROLE_HELP[form.role]}</p>
          </div>
          <div className="space-y-1 border-t pt-3">
            <Label htmlFor="new-actor-password">Tu contraseña, para confirmarlo</Label>
            <Input
              id="new-actor-password"
              type="password"
              autoComplete="current-password"
              value={form.actorPassword}
              onChange={(e) => setForm((f) => ({ ...f, actorPassword: e.target.value }))}
            />
            {fieldError('actorPassword')}
          </div>
          <DialogFooter>
            <Button type="submit" disabled={create.isPending}>
              Crear
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type DialogState =
  | { kind: 'new' }
  | { kind: 'edit' | 'deactivate' | 'twoFactor'; admin: SuperAdminDto }
  | null;

export default function SuperAdminsPage() {
  const me = useAdminMe();
  const list = useAdminSuperAdmins();
  const actions = useAccountActions();
  const [dialog, setDialog] = useState<DialogState>(null);
  const close = () => setDialog(null);

  const canManage = me.data?.role === 'superadmin';

  // Quien es propietario lo ve en su fila; sin propietaria, cualquiera puede marcarla.
  const owner = (list.data ?? []).find((a) => a.isOwner);
  const iAmOwner = !!owner && owner.id === me.data?.id;

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Super admins</h1>
          <p className="text-sm text-muted-foreground">
            Quién tiene acceso a la plataforma. Solo un superadmin puede gestionar las cuentas.
          </p>
        </div>
        {canManage && <Button onClick={() => setDialog({ kind: 'new' })}>Nueva cuenta</Button>}
      </div>

      {me.isError && (
        <AdminError
          message="No hemos podido comprobar tus permisos: faltan los botones de gestión."
          onRetry={() => void me.refetch()}
        />
      )}

      {canManage && list.data && !owner && (
        <div className="flex flex-col gap-2 rounded-md border border-amber-500/50 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <p>
            No hay ninguna cuenta propietaria. Márcala para que nadie más pueda desactivarla ni
            cambiarle el acceso.
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={actions.pending}
            onClick={() => me.data && void actions.makeOwner(me.data, true)}
          >
            Hacer la mía propietaria
          </Button>
        </div>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Cuentas</CardTitle>
        </CardHeader>
        <CardContent>
          {list.isError && !list.data ? (
            <AdminError
              message="No se pudieron cargar las cuentas."
              onRetry={() => void list.refetch()}
            />
          ) : list.isLoading ? (
            <Skeleton className="h-24" />
          ) : (
            <ul className="divide-y">
              {(list.data ?? []).map((a) => {
                const isMe = a.id === me.data?.id;
                const invited = !!a.invitation;
                // La cuenta propietaria solo la toca ella misma.
                const locked = !!a.isOwner && !isMe;
                return (
                  <li
                    key={a.id}
                    className="flex flex-col gap-2 py-3 lg:flex-row lg:items-center lg:gap-4"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">
                        {canManage ? (
                          <Link href={`/admin/super-admins/${a.id}`} className="hover:underline">
                            {a.fullName}
                          </Link>
                        ) : (
                          a.fullName
                        )}
                        {isMe && <span className="text-muted-foreground"> (tú)</span>}
                      </div>
                      <div className="break-all text-sm text-muted-foreground">{a.email}</div>
                      {a.pendingEmail && (
                        <div className="break-all text-xs text-amber-700 dark:text-amber-400">
                          Pendiente de confirmar: {a.pendingEmail}
                        </div>
                      )}
                      <div className="text-xs text-muted-foreground">
                        {a.lastActiveAt
                          ? `Último uso: ${formatDateTime(a.lastActiveAt)}`
                          : 'No ha entrado nunca'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <StateBadge admin={a} />
                      {a.isOwner && <Badge>Propietaria</Badge>}
                      <Badge variant="outline">{a.twoFactorEnabled ? 'Con 2FA' : 'Sin 2FA'}</Badge>
                      {a.role === 'sales' ? (
                        <Link href={`/admin/sales-team/${a.id}`}>
                          <Badge variant="outline">{SUPER_ADMIN_ROLE_LABELS.sales}</Badge>
                        </Link>
                      ) : canManage && !isMe && !a.isOwner ? (
                        <select
                          aria-label={`Rol de ${a.fullName}`}
                          className="h-8 rounded-md border bg-background px-2 text-sm"
                          value={a.role}
                          disabled={actions.pending}
                          onChange={(e) =>
                            void actions.changeRole(a, e.target.value as SuperAdminRoleValue)
                          }
                          // La rueda del ratón no cambia el rol sin querer.
                          onWheel={(e) => e.currentTarget.blur()}
                        >
                          {ROLE_OPTIONS.map((role) => (
                            <option key={role} value={role}>
                              {SUPER_ADMIN_ROLE_LABELS[role]}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Badge variant={a.role === 'superadmin' ? 'default' : 'secondary'}>
                          {SUPER_ADMIN_ROLE_LABELS[a.role]}
                        </Badge>
                      )}
                    </div>
                    {canManage && (
                      <div className="flex items-center gap-2 lg:w-56 lg:justify-end">
                        {invited ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={actions.pending}
                            onClick={() => void actions.resendInvitation(a)}
                          >
                            Reenviar invitación
                          </Button>
                        ) : isMe || locked ? null : a.isActive ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setDialog({ kind: 'deactivate', admin: a })}
                          >
                            Desactivar
                          </Button>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={actions.pending}
                            onClick={() => void actions.reactivate(a)}
                          >
                            Reactivar
                          </Button>
                        )}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Más acciones sobre ${a.fullName}`}
                            >
                              <MoreHorizontal className="size-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem asChild>
                              <Link href={`/admin/super-admins/${a.id}`}>
                                Ver la ficha y sus sesiones
                              </Link>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() => setDialog({ kind: 'edit', admin: a })}
                            >
                              {locked ? 'Editar el nombre' : 'Editar nombre y email'}
                            </DropdownMenuItem>
                            {a.pendingEmail && !locked && (
                              <DropdownMenuItem onSelect={() => void actions.cancelEmailChange(a)}>
                                Anular el cambio de email
                              </DropdownMenuItem>
                            )}
                            {iAmOwner && !isMe && a.isActive && a.role === 'superadmin' && (
                              <DropdownMenuItem onSelect={() => void actions.makeOwner(a, false)}>
                                Pasarle la cuenta propietaria
                              </DropdownMenuItem>
                            )}
                            {!isMe && !locked && a.twoFactorEnabled && (
                              <DropdownMenuItem
                                onSelect={() => setDialog({ kind: 'twoFactor', admin: a })}
                              >
                                Restablecer verificación en dos pasos
                              </DropdownMenuItem>
                            )}
                            {!isMe && !locked && !a.lastLoginAt && (
                              <DropdownMenuItem
                                className="text-destructive"
                                onSelect={() => void actions.remove(a, invited)}
                              >
                                {invited ? 'Cancelar invitación' : 'Borrar cuenta'}
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {dialog?.kind === 'new' && <NewAccountDialog onClose={close} />}
      {dialog?.kind === 'edit' && (
        <EditAccountDialog
          admin={dialog.admin}
          emailLocked={!!dialog.admin.isOwner && dialog.admin.id !== me.data?.id}
          onClose={close}
        />
      )}
      {dialog?.kind === 'deactivate' && (
        <DeactivateAccountDialog account={dialog.admin} onClose={close} />
      )}
      {dialog?.kind === 'twoFactor' && (
        <ResetTwoFactorDialog account={dialog.admin} onClose={close} />
      )}
    </div>
  );
}
