'use client';

import {
  superAdminAuditLabel,
  SUPER_ADMIN_ROLE_HELP,
  SUPER_ADMIN_ROLE_LABELS,
  type SuperAdminAccountDetailDto,
} from '@storageos/shared';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import {
  ResetTwoFactorDialog,
  useAccountActions,
} from '@/components/admin/super-admins/account-actions';
import { StateBadge } from '@/components/admin/super-admins/account-badges';
import { DeactivateAccountDialog } from '@/components/admin/super-admins/deactivate-account-dialog';
import { EditAccountDialog } from '@/components/admin/super-admins/edit-account-dialog';
import { useConfirm } from '@/components/confirm-provider';
import { BackLink } from '@/components/layout/back-link';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  useAdminMe,
  useCloseSuperAdminSession,
  useRevokeSuperAdminSessions,
  useSuperAdminAccount,
} from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatDateTime } from '@/lib/format';

const errorMessage = (err: unknown) => (err instanceof ApiError ? err.body.message : 'Error');

/** Ficha de una cuenta del panel. */
export default function SuperAdminAccountPage() {
  const { id } = useParams<{ id: string }>();
  const me = useAdminMe();
  const detail = useSuperAdminAccount(id);
  const actions = useAccountActions(() => void detail.refetch());
  const [dialog, setDialog] = useState<'edit' | 'deactivate' | 'twoFactor' | null>(null);
  const close = () => {
    setDialog(null);
    void detail.refetch();
  };

  const data = detail.data;
  const account = data?.account;
  const isMe = account?.id === me.data?.id;
  const locked = !!account?.isOwner && !isMe;

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <BackLink href="/admin/super-admins" label="Super admins" />
      {detail.isError && !data ? (
        <AdminError message="No se pudo cargar la cuenta." onRetry={() => void detail.refetch()} />
      ) : !data || !account ? (
        <Skeleton className="h-48" />
      ) : (
        <>
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0 space-y-1">
              <h1 className="text-2xl font-semibold tracking-tight">
                {account.fullName}
                {isMe && <span className="text-muted-foreground"> (tú)</span>}
              </h1>
              <p className="break-all text-sm text-muted-foreground">{account.email}</p>
              {account.pendingEmail && (
                <p className="break-all text-sm text-amber-700 dark:text-amber-400">
                  Pendiente de confirmar: {account.pendingEmail}
                </p>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <StateBadge admin={account} />
                <Badge variant="secondary">{SUPER_ADMIN_ROLE_LABELS[account.role]}</Badge>
                {account.isOwner && <Badge>Propietaria</Badge>}
              </div>
              <p className="text-xs text-muted-foreground">
                {SUPER_ADMIN_ROLE_HELP[account.role]}
                {account.isOwner &&
                  ' Es la cuenta propietaria: nadie más puede desactivarla ni cambiarle el rol, el email o la verificación en dos pasos.'}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog('edit')}>
                {locked ? 'Editar el nombre' : 'Editar'}
              </Button>
              {account.pendingEmail && !locked && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={actions.pending}
                  onClick={() => void actions.cancelEmailChange(account)}
                >
                  Anular el cambio de email
                </Button>
              )}
              {account.invitation && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={actions.pending}
                  onClick={() => void actions.resendInvitation(account)}
                >
                  Reenviar invitación
                </Button>
              )}
              {!isMe && !locked && !account.invitation && account.twoFactorEnabled && (
                <Button variant="outline" size="sm" onClick={() => setDialog('twoFactor')}>
                  Restablecer dos pasos
                </Button>
              )}
              {!isMe && !locked && !account.invitation && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={actions.pending}
                  onClick={() =>
                    account.isActive ? setDialog('deactivate') : void actions.reactivate(account)
                  }
                >
                  {account.isActive ? 'Desactivar' : 'Reactivar'}
                </Button>
              )}
              {account.role === 'sales' && (
                <Button asChild variant="outline" size="sm">
                  <Link href={`/admin/sales-team/${account.id}`}>Ficha comercial</Link>
                </Button>
              )}
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <ActivityCard data={data} />
            <TwoFactorCard data={data} />
          </div>
          <SessionsCard data={data} isMe={isMe} onChange={() => void detail.refetch()} />
          <div className="grid gap-4 lg:grid-cols-2">
            <ActionsCard data={data} />
            <DevicesCard data={data} />
          </div>

          {dialog === 'edit' && (
            <EditAccountDialog admin={account} emailLocked={locked} onClose={close} />
          )}
          {dialog === 'deactivate' && <DeactivateAccountDialog account={account} onClose={close} />}
          {dialog === 'twoFactor' && <ResetTwoFactorDialog account={account} onClose={close} />}
        </>
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}

function ActivityCard({ data }: { data: SuperAdminAccountDetailDto }) {
  const { activity, account } = data;
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Actividad</CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="space-y-1.5 text-sm">
          <Fact
            label="Último uso"
            value={activity.lastActiveAt ? formatDateTime(activity.lastActiveAt) : 'Nunca'}
          />
          <Fact
            label="Última entrada con contraseña"
            value={activity.lastLoginAt ? formatDateTime(activity.lastLoginAt) : 'Nunca'}
          />
          <Fact label="Días con actividad (últimos 30)" value={String(activity.activeDaysLast30)} />
          <Fact label="Acciones anotadas (últimos 30)" value={String(activity.actionsLast30Days)} />
          <Fact label="Cuenta creada" value={formatDate(account.createdAt)} />
        </dl>
      </CardContent>
    </Card>
  );
}

function TwoFactorCard({ data }: { data: SuperAdminAccountDetailDto }) {
  const t = data.twoFactor;
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Verificación en dos pasos</CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="space-y-1.5 text-sm">
          <Fact label="Estado" value={t.enabled ? 'Activada' : 'Sin activar'} />
          <Fact label="Obligatoria para esta cuenta" value={t.required ? 'Sí' : 'No'} />
          {t.enabled && t.enrolledAt && (
            <Fact label="Activada el" value={formatDate(t.enrolledAt)} />
          )}
          {t.enabled && (
            <Fact label="Códigos de recuperación sin usar" value={String(t.recoveryCodesLeft)} />
          )}
          {t.deadline && (
            <Fact
              label={
                new Date(t.deadline).getTime() > Date.now()
                  ? 'Tiene que activarla antes del'
                  : 'Bloqueada hasta activarla desde el'
              }
              value={formatDate(t.deadline)}
            />
          )}
        </dl>
        {t.enabled && t.recoveryCodesLeft <= 2 && (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
            Le quedan pocos códigos: conviene que genere otros desde «Seguridad».
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function SessionsCard({
  data,
  isMe,
  onChange,
}: {
  data: SuperAdminAccountDetailDto;
  isMe: boolean;
  onChange: () => void;
}) {
  const confirm = useConfirm();
  const revoke = useRevokeSuperAdminSessions();
  const closeOne = useCloseSuperAdminSession();
  const { account, sessions } = data;

  async function closeAll() {
    const ok = await confirm({
      title: isMe ? 'Cerrar todas tus sesiones' : `Cerrar las sesiones de ${account.fullName}`,
      description: isMe
        ? 'También la de este navegador: tendrás que volver a entrar.'
        : 'Tendrá que volver a entrar en todos sus dispositivos.',
      confirmLabel: 'Cerrar todas',
      destructive: true,
    });
    if (!ok) return;
    try {
      const { revoked } = await revoke.mutateAsync(account.id);
      toast.success(revoked === 1 ? 'Sesión cerrada.' : `${revoked} sesiones cerradas.`);
      onChange();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function close(sessionId: string) {
    try {
      await closeOne.mutateAsync({ id: account.id, sessionId });
      toast.success('Sesión cerrada.');
      onChange();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="text-base">Sesiones abiertas</CardTitle>
        {/* Siempre disponible: sin sesiones abiertas puede quedar un acceso vivo
            unas horas, y esto también lo corta. */}
        <Button
          variant="outline"
          size="sm"
          disabled={revoke.isPending}
          onClick={() => void closeAll()}
        >
          Cerrar todas
        </Button>
      </CardHeader>
      <CardContent>
        {sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No tiene sesiones abiertas.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {sessions.map((s) => (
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
      </CardContent>
    </Card>
  );
}

function ActionsCard({ data }: { data: SuperAdminAccountDetailDto }) {
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="text-base">Últimas acciones</CardTitle>
        <Link
          href={`/admin/audit-logs?admin=${data.account.id}`}
          className="text-sm text-primary hover:underline"
        >
          Ver todas en el registro
        </Link>
      </CardHeader>
      <CardContent>
        {data.recentActions.length === 0 ? (
          <p className="text-sm text-muted-foreground">Todavía no ha hecho nada.</p>
        ) : (
          <ul className="divide-y text-sm">
            {data.recentActions.map((a) => (
              <li key={a.id} className="py-1.5">
                <div>
                  {superAdminAuditLabel(a.action)}
                  {a.tenantName && <span className="text-muted-foreground"> · {a.tenantName}</span>}
                </div>
                <div className="text-xs text-muted-foreground">
                  {formatDateTime(a.occurredAt)}
                  {a.ipAddress ? ` · ${a.ipAddress}` : ''}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function DevicesCard({ data }: { data: SuperAdminAccountDetailDto }) {
  const group = (kind: 'device' | 'ip', title: string) => {
    const rows = data.devices.filter((d) => d.kind === kind);
    if (rows.length === 0) return null;
    return (
      <div>
        <p className="font-medium">{title}</p>
        <ul className="divide-y">
          {rows.map((d) => (
            <li key={d.value} className="flex flex-wrap justify-between gap-x-3 py-1.5">
              <span className="break-all">{d.value}</span>
              <span className="text-xs text-muted-foreground">
                última entrada {formatDate(d.lastSeenAt)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  };
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Desde dónde ha entrado</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {data.devices.length === 0 ? (
          <p className="text-muted-foreground">Aún no hay entradas registradas.</p>
        ) : (
          <>
            {group('device', 'Navegadores')}
            {group('ip', 'Direcciones IP')}
          </>
        )}
      </CardContent>
    </Card>
  );
}
