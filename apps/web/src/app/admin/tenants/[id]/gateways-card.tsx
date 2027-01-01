'use client';

import {
  type AdminControllerDoorDto,
  type AdminControllerDto,
  type AdminGatewayDto,
  GATEWAY_CONNECTION_MODE_LABELS,
  GATEWAY_UPDATE_CHANNEL_LABELS,
  type GatewayEnrolCodeDto,
  type GatewayUpdateChannel,
  GatewayUpdateChannelEnum,
} from '@storageos/shared';
import { DoorOpen, Loader2, MoreHorizontal, Plus, Router } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import {
  ControllerDialog,
  DoorDialog,
  EnrolCodeDialog,
  errorText,
  GatewayDialog,
} from './gateway-dialogs';
import { GatewayMaintenanceLine } from './gateway-maintenance';
import { CertChangedNotice, GatewaySupport } from './gateway-support';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  type GatewayActions,
  useAdminGateways,
  useGatewayActions,
} from '@/lib/admin/gateway-hooks';
import { useAdminTenantFacilities } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

type Open =
  | { kind: 'gateway'; gateway?: AdminGatewayDto }
  | { kind: 'controller'; gateway: AdminGatewayDto; controller?: AdminControllerDto }
  | { kind: 'door'; gateway: AdminGatewayDto; controller: AdminControllerDto };

/** Equipos que llevan los códigos a las puertas de cada local del tenant. */
export function GatewaysCard({ tenantId }: { tenantId: string }) {
  const canEdit = useIsSuperadmin();
  const gateways = useAdminGateways(tenantId);
  const facilities = useAdminTenantFacilities(tenantId);
  const actions = useGatewayActions(tenantId);
  const [open, setOpen] = useState<Open | null>(null);
  const [code, setCode] = useState<GatewayEnrolCodeDto | null>(null);
  const close = () => setOpen(null);

  const list = gateways.data ?? [];
  const withoutGateway = (facilities.data ?? []).filter(
    (f) => !list.some((g) => g.facilityId === f.id),
  );

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div className="space-y-1.5">
          <CardTitle className="flex items-center gap-2 text-base">
            <Router className="size-4" />
            Gateways de accesos
          </CardTitle>
          <CardDescription>
            Un equipo por local conecta TrasterOS con las controladoras de sus puertas.
          </CardDescription>
        </div>
        {canEdit && withoutGateway.length > 0 && (
          <Button size="sm" onClick={() => setOpen({ kind: 'gateway' })}>
            <Plus className="size-4" />
            Añadir gateway
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {gateways.isError && !gateways.data ? (
          <AdminError
            message="No se pudieron cargar los gateways."
            onRetry={() => void gateways.refetch()}
          />
        ) : gateways.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : list.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {facilities.data?.length === 0
              ? 'Este tenant aún no tiene ningún local.'
              : 'Ningún local tiene gateway. Sin él, sus controladoras Dahua no reciben códigos.'}
          </p>
        ) : (
          list.map((g) => (
            <GatewayItem
              key={g.id}
              tenantId={tenantId}
              gateway={g}
              actions={actions}
              canEdit={canEdit}
              onOpen={setOpen}
              onCode={setCode}
            />
          ))
        )}
      </CardContent>

      {open?.kind === 'gateway' && (
        <GatewayDialog
          {...(open.gateway ? { gateway: open.gateway } : {})}
          facilities={withoutGateway}
          defaultMode={list[0]?.connectionMode ?? 'raspberry'}
          actions={actions}
          onCreated={setCode}
          onClose={close}
        />
      )}
      {open?.kind === 'controller' && (
        <ControllerDialog
          gatewayId={open.gateway.id}
          {...(open.controller ? { controller: open.controller } : {})}
          actions={actions}
          onClose={close}
        />
      )}
      {open?.kind === 'door' && (
        <DoorDialog
          tenantId={tenantId}
          gateway={open.gateway}
          controller={open.controller}
          actions={actions}
          onClose={close}
        />
      )}
      {code && <EnrolCodeDialog data={code} onClose={() => setCode(null)} />}
    </Card>
  );
}

function stateOf(g: AdminGatewayDto): {
  label: string;
  variant: 'default' | 'secondary' | 'destructive';
} {
  if (!g.enrolledAt) return { label: 'Sin dar de alta', variant: 'secondary' };
  return g.isOnline
    ? { label: 'Conectado', variant: 'default' }
    : { label: 'Sin conexión', variant: 'destructive' };
}

function GatewayItem({
  tenantId,
  gateway: g,
  actions,
  canEdit,
  onOpen,
  onCode,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  actions: GatewayActions;
  canEdit: boolean;
  onOpen: (open: Open) => void;
  onCode: (code: GatewayEnrolCodeDto) => void;
}) {
  const ask = useConfirm();
  const state = stateOf(g);

  async function newCode() {
    try {
      onCode(await actions.renewCode(g.id));
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function disconnect() {
    const ok = await ask({
      title: `¿Desconectar el equipo de ${g.facilityName}?`,
      description:
        'Deja de poder conectarse en el acto. Hazlo si se ha perdido o lo han robado, y cambia también la contraseña de sus controladoras: el equipo la guarda. Si sigue en el local, desenchúfalo: podría seguir escribiendo sus códigos en las puertas. Los códigos que ya están en las puertas siguen abriendo.',
      confirmLabel: 'Desconectar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await actions.disconnect(g.id);
      toast.success(
        'Equipo desconectado. Desenchufa el anterior. Para poner otro, pide un código nuevo.',
      );
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function lost() {
    const ok = await ask({
      title: `¿Dar por perdido el equipo de ${g.facilityName}?`,
      description:
        'Lo desconecta y cambia TODOS los PIN de este local. Los inquilinos con correo reciben el nuevo. Los PIN antiguos pueden seguir abriendo hasta que conectes otro equipo que los quite, y la contraseña de las controladoras hay que cambiarla a mano: el equipo perdido la guarda.',
      confirmLabel: 'Desconectar y cambiar los PIN',
      destructive: true,
    });
    if (!ok) return;
    try {
      const r = await actions.lost(g.id);
      toast.success(
        `${r.changed} PIN cambiados, ${r.emailed} avisos enviados.` +
          (r.manual.length ? ` Avisa a mano a: ${r.manual.join(', ')}.` : '') +
          (r.failed ? ` ${r.failed} no se han podido cambiar.` : ''),
        { duration: 30_000 },
      );
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function retryFailed() {
    const ok = await ask({
      title: `¿Volver a ofrecer ${g.failedVersions.join(', ')}?`,
      description:
        'Hazlo si volvió atrás por un motivo pasajero (un corte de internet en la ventana). La intentará otra vez la próxima madrugada; si vuelve a fallar, regresa sola a la anterior.',
      confirmLabel: 'Volver a ofrecer',
    });
    if (!ok) return;
    try {
      await actions.update(g.id, { retryFailedUpdates: true });
      toast.success('Se la volverá a ofrecer esta madrugada.');
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function setChannel(channel: GatewayUpdateChannel) {
    try {
      await actions.update(g.id, { updateChannel: channel });
      toast.success(`Actualizaciones: ${GATEWAY_UPDATE_CHANNEL_LABELS[channel].toLowerCase()}.`);
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  const facts = [
    GATEWAY_CONNECTION_MODE_LABELS[g.connectionMode],
    g.version ? `versión ${g.version}${g.arch ? ` (${g.arch})` : ''}` : null,
    g.health.temperatureC !== undefined ? `${Math.round(g.health.temperatureC)} °C` : null,
    g.health.memoryAvailableMb !== undefined
      ? `${g.health.memoryAvailableMb} MB de memoria libres`
      : null,
    g.health.diskFreeMb !== undefined
      ? `${(g.health.diskFreeMb / 1024).toFixed(1).replace('.', ',')} GB libres`
      : null,
    !g.isOnline && g.lastSeenAt ? `última conexión ${formatDateTime(g.lastSeenAt)}` : null,
  ].filter(Boolean);

  return (
    <div className="space-y-4 rounded-lg border p-4 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            {g.facilityName}
            <Badge variant={state.variant}>{state.label}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {g.name} · {facts.join(' · ')}
          </p>
          {g.enrolledAt && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <label htmlFor={`gw-channel-${g.id}`}>Actualizaciones:</label>
              <select
                id={`gw-channel-${g.id}`}
                className="rounded-md border bg-background px-2 py-1 text-xs"
                value={g.updateChannel}
                disabled={!canEdit || actions.isPending}
                onChange={(e) => void setChannel(e.target.value as GatewayUpdateChannel)}
              >
                {GatewayUpdateChannelEnum.options.map((c) => (
                  <option key={c} value={c}>
                    {GATEWAY_UPDATE_CHANNEL_LABELS[c]}
                  </option>
                ))}
              </select>
              {g.lastUpdate && (
                <span className={g.lastUpdate.ok ? undefined : 'text-destructive'}>
                  {g.lastUpdate.ok
                    ? `Actualizado a la ${g.lastUpdate.version} el ${formatDateTime(g.lastUpdate.at)}`
                    : `Volvió a la anterior con la ${g.lastUpdate.version} (${formatDateTime(g.lastUpdate.at)}): ${g.lastUpdate.error ?? 'sin detalle'}${g.lastUpdate.retryable ? '. Lo vuelve a intentar la próxima madrugada' : ''}`}
                </span>
              )}
              {canEdit && g.failedVersions.length > 0 && (
                <Button
                  size="sm"
                  variant="link"
                  className="h-auto p-0 text-xs"
                  disabled={actions.isPending}
                  onClick={() => void retryFailed()}
                >
                  Volver a ofrecer
                </Button>
              )}
            </div>
          )}
          {g.rescueActive && (
            <p className="mt-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              Modo rescate activo: el SSH local está reabierto. Llevaba horas sin hablar con
              TrasterOS; se cierra solo cuando recupere la conexión.
            </p>
          )}
          {g.commissionedAt && (
            <p className="mt-1 text-xs text-muted-foreground">
              Puesto en marcha el {formatDateTime(g.commissionedAt)}.
            </p>
          )}
          {g.enrolledAt && (
            <GatewayMaintenanceLine tenantId={tenantId} gateway={g} canEdit={canEdit} />
          )}
          <GatewaySupport tenantId={tenantId} gateway={g} canEdit={canEdit} />
          {g.enrolCodeExpiresAt && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              Hay un código de alta sin usar, válido hasta el {formatDateTime(g.enrolCodeExpiresAt)}
              .
            </p>
          )}
        </div>
        {canEdit && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Acciones del gateway de ${g.facilityName}`}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => onOpen({ kind: 'gateway', gateway: g })}>
                Editar
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void newCode()}>
                {g.enrolledAt ? 'Cambiar de equipo: código nuevo' : 'Código de alta nuevo'}
              </DropdownMenuItem>
              {g.enrolledAt && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onClick={() => void disconnect()}
                  >
                    Desconectar
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onClick={() => void lost()}
                  >
                    Equipo perdido o robado…
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {g.controllers.map((c) => (
        <ControllerItem
          key={c.id}
          tenantId={tenantId}
          gateway={g}
          controller={c}
          actions={actions}
          canEdit={canEdit}
          onOpen={onOpen}
        />
      ))}
      {canEdit && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onOpen({ kind: 'controller', gateway: g })}
        >
          <Plus className="size-4" />
          Añadir controladora
        </Button>
      )}
    </div>
  );
}

function ControllerItem({
  tenantId,
  gateway: g,
  controller: c,
  actions,
  canEdit,
  onOpen,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  controller: AdminControllerDto;
  actions: GatewayActions;
  canEdit: boolean;
  onOpen: (open: Open) => void;
}) {
  const ask = useConfirm();

  async function remove() {
    const ok = await ask({
      title: `¿Borrar ${c.name}?`,
      description: 'Se borran también sus puertas. El historial de accesos se conserva.',
      confirmLabel: 'Borrar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await actions.removeController(g.id, c.id, false);
      toast.success('Controladora borrada.');
    } catch (err) {
      if (!(err instanceof ApiError && err.body.code === 'controller_has_codes')) {
        toast.error(errorText(err));
        return;
      }
      const force = await ask({
        title: 'Aún tiene códigos guardados',
        description:
          'Si la borras ahora, nadie podrá quitárselos y seguirán abriendo. Lo normal es desactivar antes sus puertas y esperar. Bórrala solo si la controladora ya no existe o la vas a restablecer.',
        confirmLabel: 'Borrar igualmente',
        destructive: true,
      });
      if (!force) return;
      try {
        await actions.removeController(g.id, c.id, true);
        toast.success('Controladora borrada.');
      } catch (again) {
        toast.error(errorText(again));
      }
    }
  }

  const free = !c.doorCount || c.doors.length < c.doorCount;
  return (
    <div className="space-y-2 rounded-md bg-muted/40 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            {c.name}
            {g.enrolledAt && (
              <Badge variant={c.isOnline ? 'outline' : 'destructive'}>
                {c.isOnline ? 'Responde' : 'No responde'}
              </Badge>
            )}
          </div>
          <p className="break-all text-xs text-muted-foreground">
            {[c.address, c.model, c.firmware].filter(Boolean).join(' · ')}
          </p>
          {!c.isOnline && c.lastError && <p className="text-xs text-destructive">{c.lastError}</p>}
          {c.foundAddress && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              El gateway la ha encontrado en {c.foundAddress}. El negocio puede usar esa dirección
              desde Accesos → Dispositivos.
            </p>
          )}
          <CertChangedNotice tenantId={tenantId} gateway={g} controller={c} canEdit={canEdit} />
          {c.ordersPending + c.ordersFailed > 0 && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {[
                c.ordersPending > 0
                  ? `${c.ordersPending} ${c.ordersPending === 1 ? 'código' : 'códigos'} en camino`
                  : null,
                c.ordersFailed > 0 ? `${c.ordersFailed} con problemas` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>
        {canEdit && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={`Acciones de ${c.name}`}>
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => onOpen({ kind: 'controller', gateway: g, controller: c })}
              >
                Editar
              </DropdownMenuItem>
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => void remove()}
              >
                Borrar
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {c.doors.length === 0 && (
        <p className="text-xs text-muted-foreground">
          Sin puertas no recibe ningún código. Añade las que controla.
        </p>
      )}
      <ul className="space-y-1">
        {c.doors.map((d) => (
          <DoorItem
            key={d.deviceId}
            door={d}
            canEdit={canEdit}
            onRename={(name) => actions.updateDoor(g.id, c.id, d.deviceId, { name })}
            onToggle={() => actions.updateDoor(g.id, c.id, d.deviceId, { isActive: !d.isActive })}
            onRemove={() => actions.removeDoor(g.id, c.id, d.deviceId)}
          />
        ))}
      </ul>
      {canEdit && free && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onOpen({ kind: 'door', gateway: g, controller: c })}
        >
          <Plus className="size-4" />
          Añadir puerta
        </Button>
      )}
    </div>
  );
}

function DoorItem({
  door: d,
  canEdit,
  onRename,
  onToggle,
  onRemove,
}: {
  door: AdminControllerDoorDto;
  canEdit: boolean;
  onRename: (name: string) => Promise<unknown>;
  onToggle: () => Promise<unknown>;
  onRemove: () => Promise<unknown>;
}) {
  const ask = useConfirm();
  const run = (fn: () => Promise<unknown>, done: string) =>
    fn().then(
      () => toast.success(done),
      (err: unknown) => toast.error(errorText(err)),
    );

  async function rename() {
    const res = await ask({
      title: 'Nombre de la puerta',
      confirmLabel: 'Guardar',
      input: { label: 'Nombre', defaultValue: d.name, required: true },
    });
    if (res) await run(() => onRename(res.value), 'Nombre cambiado.');
  }
  async function toggle() {
    if (d.isActive) {
      const ok = await ask({
        title: `¿Desactivar ${d.name}?`,
        description: 'El gateway quitará sus códigos y dejará de abrir con PIN y con tarjeta.',
        confirmLabel: 'Desactivar',
        destructive: true,
      });
      if (!ok) return;
    }
    await run(onToggle, d.isActive ? 'Puerta desactivada.' : 'Puerta activada.');
  }
  async function remove() {
    const ok = await ask({
      title: `¿Borrar ${d.name}?`,
      description: 'El historial de accesos se conserva.',
      confirmLabel: 'Borrar',
      destructive: true,
    });
    if (ok) await run(onRemove, 'Puerta borrada.');
  }

  return (
    <li className="flex items-center justify-between gap-2">
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <DoorOpen className="size-4 shrink-0 text-muted-foreground" />
        {d.name}
        <span className="text-xs text-muted-foreground">
          puerta {d.door}
          {d.unitCode ? ` · trastero ${d.unitCode}` : ''}
        </span>
        {!d.isActive && <Badge variant="secondary">Desactivada</Badge>}
      </span>
      {canEdit && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Acciones de ${d.name}`}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void rename()}>Cambiar el nombre</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void toggle()}>
              {d.isActive ? 'Desactivar' : 'Activar'}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => void remove()}
            >
              Borrar
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}
