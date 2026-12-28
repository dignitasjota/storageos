'use client';

import {
  type AdminControllerDto,
  type AdminGatewayDto,
  type CreateControllerDoorInput,
  CreateControllerSchema,
  GATEWAY_CONNECTION_MODE_LABELS,
  type GatewayConnectionMode,
  type GatewayEnrolCodeDto,
} from '@storageos/shared';
import { Copy, Loader2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { toast } from 'sonner';

import type { GatewayActions } from '@/lib/admin/gateway-hooks';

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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAdminTenantFacilityUnits } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';
import { env } from '@/lib/env';
import { formatDateTime } from '@/lib/format';

export function errorText(err: unknown): string {
  return err instanceof ApiError ? err.body.message : 'No se ha podido guardar.';
}

const MODES = Object.keys(GATEWAY_CONNECTION_MODE_LABELS) as GatewayConnectionMode[];

function FormDialog({
  title,
  description,
  onClose,
  onSubmit,
  disabled,
  submitLabel = 'Guardar',
  children,
}: {
  title: string;
  description?: ReactNode;
  onClose: () => void;
  onSubmit: () => Promise<unknown>;
  disabled?: boolean;
  submitLabel?: string;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  async function submit() {
    setBusy(true);
    try {
      await onSubmit();
      onClose();
    } catch (err) {
      toast.error(errorText(err));
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {children}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancelar
            </Button>
            <Button type="submit" disabled={busy || disabled}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Crear un gateway, o cambiar el nombre y la conexión de uno. */
export function GatewayDialog({
  gateway,
  facilities,
  defaultMode,
  actions,
  onCreated,
  onClose,
}: {
  gateway?: AdminGatewayDto;
  /** Locales que aún no tienen gateway. */
  facilities: { id: string; name: string }[];
  defaultMode: GatewayConnectionMode;
  actions: GatewayActions;
  onCreated: (code: GatewayEnrolCodeDto) => void;
  onClose: () => void;
}) {
  const [facilityId, setFacilityId] = useState(
    gateway?.facilityId ?? (facilities.length === 1 ? (facilities[0]?.id ?? '') : ''),
  );
  const [name, setName] = useState(gateway?.name ?? 'Gateway');
  const [mode, setMode] = useState<GatewayConnectionMode>(gateway?.connectionMode ?? defaultMode);
  return (
    <FormDialog
      title={gateway ? 'Editar gateway' : 'Nuevo gateway'}
      onClose={onClose}
      disabled={!facilityId || !name.trim()}
      submitLabel={gateway ? 'Guardar' : 'Crear y ver su código'}
      onSubmit={async () => {
        if (gateway) await actions.update(gateway.id, { name, connectionMode: mode });
        else onCreated(await actions.create({ facilityId, name, connectionMode: mode }));
      }}
    >
      {!gateway && (
        <Field id="gw-facility" label="Local" hint="Un gateway por local.">
          <Select value={facilityId} onValueChange={setFacilityId}>
            <SelectTrigger id="gw-facility">
              <SelectValue placeholder="Elige el local" />
            </SelectTrigger>
            <SelectContent>
              {facilities.map((f) => (
                <SelectItem key={f.id} value={f.id}>
                  {f.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      <Field id="gw-name" label="Nombre">
        <Input id="gw-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field
        id="gw-mode"
        label="Forma de conexión"
        hint={
          mode === 'raspberry'
            ? 'El equipo se instala en el local y llama él a TrasterOS. Es la recomendada: sirve con cualquier operador, también con CG-NAT.'
            : 'El programa del gateway corre en el servidor de TrasterOS, en un contenedor propio de este local que se monta a mano.'
        }
      >
        <Select value={mode} onValueChange={(v) => setMode(v as GatewayConnectionMode)}>
          <SelectTrigger id="gw-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MODES.map((m) => (
              <SelectItem key={m} value={m}>
                {GATEWAY_CONNECTION_MODE_LABELS[m]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </FormDialog>
  );
}

const DEFAULT_CLOUD = 'https://api.trasteros.pro';

/** El código de alta solo se enseña una vez. */
export function EnrolCodeDialog({
  data,
  onClose,
}: {
  data: GatewayEnrolCodeDto;
  onClose: () => void;
}) {
  const cloud = env.apiUrl;
  const command = `trasteros-gateway enrol -code ${data.code}${
    cloud === DEFAULT_CLOUD ? '' : ` -cloud ${cloud}`
  }`;
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast.success('Copiado.'),
      () => toast.error('No se pudo copiar.'),
    );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Código de alta del gateway</DialogTitle>
          <DialogDescription>
            No se vuelve a enseñar. Vale una vez, hasta el {formatDateTime(data.expiresAt)}.
            {data.gateway.enrolledAt &&
              ' El equipo actual sigue funcionando hasta que el nuevo lo use. Cuando lo haga, desenchufa el anterior.'}
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 p-3">
          <span className="font-mono text-lg tracking-wider">{data.code}</span>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Copiar el código"
            onClick={() => void copy(data.code)}
          >
            <Copy className="size-4" />
          </Button>
        </div>
        <div className="space-y-2 text-sm">
          <p>En el equipo del local, con el programa instalado:</p>
          {[command, 'trasteros-gateway run'].map((c) => (
            <div
              key={c}
              className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2"
            >
              <code className="min-w-0 break-all text-xs">{c}</code>
              <Button
                size="icon"
                variant="ghost"
                aria-label="Copiar la orden"
                onClick={() => void copy(c)}
              >
                <Copy className="size-4" />
              </Button>
            </div>
          ))}
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Ya lo tengo</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ControllerDialog({
  gatewayId,
  controller,
  actions,
  onClose,
}: {
  gatewayId: string;
  controller?: AdminControllerDto;
  actions: GatewayActions;
  onClose: () => void;
}) {
  const [name, setName] = useState(controller?.name ?? '');
  const [address, setAddress] = useState(controller?.address ?? '');
  const [username, setUsername] = useState(controller?.username ?? 'admin');
  const [password, setPassword] = useState('');
  const values = { name, address, username };
  const parsed = CreateControllerSchema.safeParse({
    ...values,
    password: password || (controller ? 'sin cambios' : ''),
  });
  const addressError =
    address && !parsed.success
      ? parsed.error.issues.find((i) => i.path[0] === 'address')?.message
      : undefined;
  return (
    <FormDialog
      title={controller ? `Editar ${controller.name}` : 'Añadir controladora'}
      description="La dirección es la que tiene en la red del local. No hace falta abrir ningún puerto."
      onClose={onClose}
      disabled={!parsed.success}
      onSubmit={() =>
        controller
          ? actions.updateController(gatewayId, controller.id, {
              ...values,
              ...(password ? { password } : {}),
            })
          : actions.addController(gatewayId, { vendor: 'dahua', ...values, password })
      }
    >
      <Field id="ctl-vendor" label="Fabricante">
        <Input id="ctl-vendor" value="Dahua" disabled />
      </Field>
      <Field id="ctl-name" label="Nombre">
        <Input
          id="ctl-name"
          value={name}
          maxLength={80}
          placeholder="Entrada"
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field id="ctl-address" label="Dirección" hint={addressError}>
        <Input
          id="ctl-address"
          value={address}
          placeholder="https://192.168.1.50"
          aria-invalid={!!addressError}
          onChange={(e) => setAddress(e.target.value)}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="ctl-user" label="Usuario">
          <Input
            id="ctl-user"
            value={username}
            autoComplete="off"
            onChange={(e) => setUsername(e.target.value)}
          />
        </Field>
        <Field id="ctl-password" label="Contraseña">
          <Input
            id="ctl-password"
            type="password"
            value={password}
            autoComplete="new-password"
            placeholder={controller ? 'Vacío: no cambia' : ''}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
      </div>
    </FormDialog>
  );
}

const DOOR_TYPES: Record<CreateControllerDoorInput['type'], string> = {
  door: 'Puerta principal',
  gate: 'Cancela o verja',
  unit_lock: 'Cerradura de un trastero',
  other: 'Otra',
};

export function DoorDialog({
  tenantId,
  gateway,
  controller,
  actions,
  onClose,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  controller: AdminControllerDto;
  actions: GatewayActions;
  onClose: () => void;
}) {
  const used = new Set(controller.doors.map((d) => d.door));
  const free = Array.from({ length: controller.doorCount || 8 }, (_, i) => i + 1).filter(
    (n) => !used.has(n),
  );
  const [door, setDoor] = useState(String(free[0] ?? ''));
  const [name, setName] = useState('');
  const [type, setType] = useState<CreateControllerDoorInput['type']>('door');
  const [unitId, setUnitId] = useState('');
  const units = useAdminTenantFacilityUnits(
    tenantId,
    type === 'unit_lock' ? gateway.facilityId : null,
  );
  return (
    <FormDialog
      title={`Añadir una puerta de ${controller.name}`}
      onClose={onClose}
      disabled={!door || !name.trim() || (type === 'unit_lock' && !unitId)}
      submitLabel="Añadir"
      onSubmit={() =>
        actions.addDoor(gateway.id, controller.id, {
          door: Number(door),
          name,
          type,
          ...(type === 'unit_lock' ? { unitId } : {}),
        })
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="door-number" label="Número en la controladora">
          <Select value={door} onValueChange={setDoor}>
            <SelectTrigger id="door-number">
              <SelectValue placeholder="No quedan puertas" />
            </SelectTrigger>
            <SelectContent>
              {free.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  Puerta {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field id="door-type" label="Tipo">
          <Select
            value={type}
            onValueChange={(v) => setType(v as CreateControllerDoorInput['type'])}
          >
            <SelectTrigger id="door-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(DOOR_TYPES).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      <Field id="door-name" label="Nombre" hint="Es el que verán el negocio y sus inquilinos.">
        <Input
          id="door-name"
          value={name}
          maxLength={120}
          placeholder="Puerta principal"
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      {type === 'unit_lock' && (
        <Field id="door-unit" label="Trastero" hint="Solo abrirá a quien lo tenga.">
          <Select value={unitId} onValueChange={setUnitId}>
            <SelectTrigger id="door-unit">
              <SelectValue placeholder={units.isLoading ? 'Cargando…' : 'Elige el trastero'} />
            </SelectTrigger>
            <SelectContent>
              {(units.data ?? []).map((u) => (
                <SelectItem key={u.id} value={u.id}>
                  {u.code}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
    </FormDialog>
  );
}
