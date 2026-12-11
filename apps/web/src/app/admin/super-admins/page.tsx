'use client';

import {
  CreateSuperAdminSchema,
  SUPER_ADMIN_ROLE_HELP,
  SUPER_ADMIN_ROLE_LABELS,
  UpdateSuperAdminSchema,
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
import { DeactivateAccountDialog } from '@/components/admin/super-admins/deactivate-account-dialog';
import { useConfirm } from '@/components/confirm-provider';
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
import {
  useAdminMe,
  useAdminSuperAdmins,
  useCloseSuperAdminSession,
  useCreateSuperAdmin,
  useRevokeSuperAdminSessions,
  useSetSuperAdminRole,
  useSuperAdminSessions,
  useUpdateSuperAdmin,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatDateTime } from '@/lib/format';

const errorMessage = (err: unknown) => (err instanceof ApiError ? err.body.message : 'Error');
const ROLE_OPTIONS = ['support', 'superadmin'] as const;

/** Sesiones abiertas de una cuenta, para cerrar una o todas. */
function SessionsDialog({
  admin,
  isMe,
  onClose,
}: {
  admin: SuperAdminDto;
  isMe: boolean;
  onClose: () => void;
}) {
  const confirm = useConfirm();
  const sessions = useSuperAdminSessions(admin.id);
  const revoke = useRevokeSuperAdminSessions();
  const closeOne = useCloseSuperAdminSession();

  async function closeAll() {
    const ok = await confirm({
      title: isMe ? 'Cerrar todas tus sesiones' : `Cerrar las sesiones de ${admin.fullName}`,
      description: isMe
        ? 'También la de este navegador: tendrás que volver a entrar.'
        : 'Tendrá que volver a entrar en todos sus dispositivos.',
      confirmLabel: 'Cerrar todas',
      destructive: true,
    });
    if (!ok) return;
    try {
      const { revoked } = await revoke.mutateAsync(admin.id);
      toast.success(revoked === 1 ? 'Sesión cerrada.' : `${revoked} sesiones cerradas.`);
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function close(sessionId: string) {
    try {
      await closeOne.mutateAsync({ id: admin.id, sessionId });
      toast.success('Sesión cerrada.');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const rows = sessions.data ?? [];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Sesiones de {admin.fullName}</DialogTitle>
          <DialogDescription>Dispositivos con la sesión abierta ahora.</DialogDescription>
        </DialogHeader>
        {sessions.isError ? (
          <AdminError
            message="No se pudieron cargar sus sesiones."
            onRetry={() => void sessions.refetch()}
          />
        ) : sessions.isLoading ? (
          <Skeleton className="h-16" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No tiene sesiones abiertas.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {rows.map((s) => (
              <li key={s.id} className="flex items-center gap-2 rounded-md border p-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate">{s.userAgent ?? 'Dispositivo desconocido'}</div>
                  <div className="text-xs text-muted-foreground">
                    {s.ipAddress ?? 'IP desconocida'} · última renovación{' '}
                    {formatDateTime(s.createdAt)}
                  </div>
                </div>
                {s.current ? (
                  <Badge variant="outline">Esta</Badge>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={closeOne.isPending}
                    onClick={() => void close(s.id)}
                  >
                    Cerrar
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        <DialogFooter>
          {/* Siempre disponible: sin sesiones abiertas puede quedar un acceso vivo
              unas horas, y esto también lo corta. */}
          <Button variant="destructive" disabled={revoke.isPending} onClick={() => void closeAll()}>
            Cerrar todas
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Se monta al abrir: al cerrar no queda nada escrito. */
function NewAccountDialog({ onClose }: { onClose: () => void }) {
  const create = useCreateSuperAdmin();
  const [form, setForm] = useState({
    email: '',
    fullName: '',
    password: '',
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

function EditAccountDialog({
  admin,
  isMe,
  onClose,
}: {
  admin: SuperAdminDto;
  isMe: boolean;
  onClose: () => void;
}) {
  const update = useUpdateSuperAdmin();
  const [fullName, setFullName] = useState(admin.fullName);
  const [email, setEmail] = useState(admin.email);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = UpdateSuperAdminSchema.safeParse({ fullName, ...(isMe ? {} : { email }) });
    if (!parsed.success) {
      toast.error('Revisa el nombre (mínimo 2 letras) y el email.');
      return;
    }
    try {
      const result = await update.mutateAsync({ id: admin.id, ...parsed.data });
      if (result.invitation && result.email !== admin.email) {
        toastEmailResult('Datos guardados.', result);
      } else toast.success('Datos guardados.');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Editar la cuenta</DialogTitle>
          <DialogDescription>
            {isMe
              ? 'Tu email no se puede cambiar desde aquí.'
              : 'Al cambiar el email, entrará con el nuevo. Avisamos a la dirección anterior.'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="edit-name">Nombre completo</Label>
            <Input id="edit-name" value={fullName} onChange={(e) => setFullName(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="edit-email">Email</Label>
            <Input
              id="edit-email"
              type="email"
              value={email}
              disabled={isMe}
              onChange={(e) => setEmail(e.target.value)}
            />
            {!isMe && <EmailTypoHint value={email} onAccept={setEmail} />}
          </div>
          <DialogFooter>
            <Button type="submit" disabled={update.isPending}>
              Guardar
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StateBadge({ admin }: { admin: SuperAdminDto }) {
  if (admin.isActive) {
    return (
      <Badge variant="outline" className="text-emerald-600 dark:text-emerald-400">
        Activa
      </Badge>
    );
  }
  if (admin.invitation === 'pending') {
    return (
      <Badge variant="outline" className="text-amber-700 dark:text-amber-400">
        Invitación pendiente
        {admin.invitationExpiresAt ? ` · caduca el ${formatDate(admin.invitationExpiresAt)}` : ''}
      </Badge>
    );
  }
  if (admin.invitation === 'expired') {
    return <Badge variant="destructive">Invitación caducada</Badge>;
  }
  return <Badge variant="secondary">Desactivada</Badge>;
}

type DialogState =
  | { kind: 'new' }
  | { kind: 'edit' | 'sessions' | 'deactivate' | 'twoFactor'; admin: SuperAdminDto }
  | null;

export default function SuperAdminsPage() {
  const me = useAdminMe();
  const list = useAdminSuperAdmins();
  const setRole = useSetSuperAdminRole();
  const confirm = useConfirm();
  const actions = useAccountActions();
  const [dialog, setDialog] = useState<DialogState>(null);
  const close = () => setDialog(null);

  const canManage = me.data?.role === 'superadmin';

  async function changeRole(admin: SuperAdminDto, role: SuperAdminRoleValue) {
    const ok = await confirm({
      title: `${admin.fullName} pasa a ${SUPER_ADMIN_ROLE_LABELS[role]}`,
      description: `${SUPER_ADMIN_ROLE_HELP[role]} Se cierran las sesiones de soporte que tenga abiertas.`,
      confirmLabel: role === 'superadmin' ? 'Dar acceso total' : 'Cambiar el rol',
      destructive: true,
    });
    if (!ok) return;
    try {
      await setRole.mutateAsync({ id: admin.id, role });
      toast.success('Rol cambiado.');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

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
                return (
                  <li
                    key={a.id}
                    className="flex flex-col gap-2 py-3 lg:flex-row lg:items-center lg:gap-4"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">
                        {a.fullName}
                        {isMe && <span className="text-muted-foreground"> (tú)</span>}
                      </div>
                      <div className="break-all text-sm text-muted-foreground">{a.email}</div>
                      <div className="text-xs text-muted-foreground">
                        {a.lastActiveAt
                          ? `Último uso: ${formatDateTime(a.lastActiveAt)}`
                          : 'No ha entrado nunca'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <StateBadge admin={a} />
                      <Badge variant="outline">{a.twoFactorEnabled ? 'Con 2FA' : 'Sin 2FA'}</Badge>
                      {a.role === 'sales' ? (
                        <Link href={`/admin/sales-team/${a.id}`}>
                          <Badge variant="outline">{SUPER_ADMIN_ROLE_LABELS.sales}</Badge>
                        </Link>
                      ) : canManage && !isMe ? (
                        <select
                          aria-label={`Rol de ${a.fullName}`}
                          className="h-8 rounded-md border bg-background px-2 text-sm"
                          value={a.role}
                          disabled={setRole.isPending}
                          onChange={(e) =>
                            void changeRole(a, e.target.value as SuperAdminRoleValue)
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
                        ) : isMe ? null : a.isActive ? (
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
                            <DropdownMenuItem
                              onSelect={() => setDialog({ kind: 'edit', admin: a })}
                            >
                              Editar nombre y email
                            </DropdownMenuItem>
                            {!invited && (
                              <DropdownMenuItem
                                onSelect={() => setDialog({ kind: 'sessions', admin: a })}
                              >
                                Sesiones
                              </DropdownMenuItem>
                            )}
                            {!isMe && a.twoFactorEnabled && (
                              <DropdownMenuItem
                                onSelect={() => setDialog({ kind: 'twoFactor', admin: a })}
                              >
                                Restablecer verificación en dos pasos
                              </DropdownMenuItem>
                            )}
                            {!isMe && !a.lastLoginAt && (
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
          isMe={dialog.admin.id === me.data?.id}
          onClose={close}
        />
      )}
      {dialog?.kind === 'sessions' && (
        <SessionsDialog
          admin={dialog.admin}
          isMe={dialog.admin.id === me.data?.id}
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
