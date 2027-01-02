'use client';

import {
  type AdminGatewayDto,
  GATEWAY_MAINTENANCE_CLOSED_REASON_LABELS,
  GATEWAY_MAINTENANCE_DEFAULT_MINUTES,
  type GatewayMaintenanceOpenResultDto,
  type GatewayMaintenanceSessionDto,
  SSH_PUBLIC_KEY_REGEX,
} from '@storageos/shared';
import { Copy, Download, Loader2, Wrench } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { errorText } from './gateway-dialogs';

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
import { Textarea } from '@/components/ui/textarea';
import {
  useCloseGatewayMaintenance,
  useGatewayMaintenance,
  useMaintenanceSshKey,
  useOpenGatewayMaintenance,
  useSetMaintenanceSshKey,
} from '@/lib/admin/gateway-hooks';
import { formatDateTime } from '@/lib/format';

const DURATIONS = [
  { minutes: 30, label: '30 minutos' },
  { minutes: 60, label: '1 hora' },
  { minutes: 120, label: '2 horas' },
  { minutes: 240, label: '4 horas' },
];

const STATE_LABELS: Record<GatewayMaintenanceSessionDto['state'], string> = {
  waiting: 'Esperando al equipo',
  ready: 'Túnel listo',
  closed: 'Cerrada',
};

function copy(text: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast.success('Copiado.'),
    () => toast.error('No se pudo copiar.'),
  );
}

function download(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CopyLine({ label, text }: { label: string; text: string }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2">
      <code className="min-w-0 break-all text-xs">{text}</code>
      <Button size="icon" variant="ghost" aria-label={label} onClick={() => copy(text)}>
        <Copy className="size-4" />
      </Button>
    </div>
  );
}

/**
 * Línea de mantenimiento a distancia de un gateway dado de alta: estado de la sesión y
 * botón para abrir o ver la que hay.
 */
export function GatewayMaintenanceLine({
  tenantId,
  gateway,
  canEdit,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  canEdit: boolean;
}) {
  const overview = useGatewayMaintenance(tenantId, gateway.id);
  const [open, setOpen] = useState(false);
  const current = overview.data?.current ?? null;
  if (!overview.data) return null;
  if (!current && !canEdit && overview.data.history.length === 0) return null;

  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>Mantenimiento:</span>
      {current ? (
        <>
          <Badge variant={current.state === 'ready' ? 'default' : 'secondary'}>
            {STATE_LABELS[current.state]}
          </Badge>
          <span>hasta las {formatDateTime(current.expiresAt)}</span>
        </>
      ) : (
        <span>cerrado</span>
      )}
      <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={() => setOpen(true)}>
        {current ? 'Ver' : canEdit ? 'Abrir o ver historial' : 'Ver historial'}
      </Button>
      {open && (
        <MaintenanceDialog
          tenantId={tenantId}
          gateway={gateway}
          canEdit={canEdit}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function MaintenanceDialog({
  tenantId,
  gateway,
  canEdit,
  onClose,
}: {
  tenantId: string;
  gateway: AdminGatewayDto;
  canEdit: boolean;
  onClose: () => void;
}) {
  const overview = useGatewayMaintenance(tenantId, gateway.id);
  const openMut = useOpenGatewayMaintenance(tenantId, gateway.id);
  const closeMut = useCloseGatewayMaintenance(tenantId, gateway.id);
  const ask = useConfirm();
  const [opened, setOpened] = useState<GatewayMaintenanceOpenResultDto | null>(null);
  const [reason, setReason] = useState('');
  const [minutes, setMinutes] = useState(GATEWAY_MAINTENANCE_DEFAULT_MINUTES);
  const [confirmation, setConfirmation] = useState('');

  const data = overview.data;
  const current = data?.current ?? null;

  async function onOpen() {
    try {
      const result = await openMut.mutateAsync({
        reason: reason.trim(),
        durationMinutes: minutes,
        passwordOrCode: confirmation,
      });
      setConfirmation('');
      setOpened(result);
      download(result.fileName, result.wireguardConfig);
      toast.success('Mantenimiento abierto. Se ha descargado la configuración de WireGuard.');
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function onCloseSession(id: string) {
    const ok = await ask({
      title: '¿Cerrar el mantenimiento?',
      description: 'El túnel se corta en el equipo en menos de un minuto.',
      confirmLabel: 'Cerrar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await closeMut.mutateAsync(id);
      setOpened(null);
      toast.success('Mantenimiento cerrado.');
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Mantenimiento de {gateway.facilityName}</DialogTitle>
          <DialogDescription>
            Abre un túnel WireGuard hasta este equipo para entrar por SSH. Se cierra solo al vencer,
            se avisa a los propietarios del negocio y queda registrado.
          </DialogDescription>
        </DialogHeader>

        {!data ? (
          <Loader2 className="mx-auto size-5 animate-spin text-muted-foreground" />
        ) : current ? (
          <CurrentSession
            session={current}
            opened={opened?.session.id === current.id ? opened : null}
            canEdit={canEdit}
            closing={closeMut.isPending}
            onClose={() => void onCloseSession(current.id)}
          />
        ) : canEdit ? (
          !data.available ? (
            <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
              El túnel de mantenimiento no está configurado en el servidor (concentrador
              <code className="mx-1">wg-hub</code> y su dirección pública). Ver DEPLOYMENT §302.
            </p>
          ) : (
            <div className="space-y-4">
              <SshKeyField />
              <div className="space-y-1.5">
                <Label htmlFor="maint-reason">Motivo</Label>
                <Textarea
                  id="maint-reason"
                  rows={2}
                  maxLength={500}
                  placeholder="Ej.: la controladora no responde desde el gateway"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  Queda en el registro. No se envía al negocio.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="maint-duration">Duración</Label>
                <select
                  id="maint-duration"
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={minutes}
                  onChange={(e) => setMinutes(Number(e.target.value))}
                >
                  {DURATIONS.map((d) => (
                    <option key={d.minutes} value={d.minutes}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </div>
              <StepUpField id="maint-confirm" value={confirmation} onChange={setConfirmation} />
              <DialogFooter>
                <Button
                  disabled={reason.trim().length < 5 || !confirmation || openMut.isPending}
                  onClick={() => void onOpen()}
                >
                  {openMut.isPending ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Wrench className="size-4" />
                  )}
                  Abrir mantenimiento
                </Button>
              </DialogFooter>
            </div>
          )
        ) : (
          <p className="text-sm text-muted-foreground">No hay ningún mantenimiento abierto.</p>
        )}

        {data && data.history.length > 0 && (
          <div className="space-y-2 border-t pt-4">
            <p className="text-sm font-medium">Historial</p>
            <ul className="space-y-2 text-xs">
              {data.history.map((s) => (
                <li key={s.id} className="rounded-md border p-2">
                  <div className="flex flex-wrap justify-between gap-2">
                    <span className="font-medium">{formatDateTime(s.openedAt)}</span>
                    <span className="text-muted-foreground">
                      {s.closedReason
                        ? GATEWAY_MAINTENANCE_CLOSED_REASON_LABELS[s.closedReason]
                        : STATE_LABELS[s.state]}
                      {s.closedAt ? ` · ${formatDateTime(s.closedAt)}` : ''}
                    </span>
                  </div>
                  <p className="text-muted-foreground">
                    {s.openedBy ?? 'Super admin eliminado'} · {s.reason}
                    {s.readyAt ? '' : ' · el equipo no llegó a levantar el túnel'}
                  </p>
                  {s.closeError && <p className="text-destructive">{s.closeError}</p>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CurrentSession({
  session,
  opened,
  canEdit,
  closing,
  onClose,
}: {
  session: GatewayMaintenanceSessionDto;
  opened: GatewayMaintenanceOpenResultDto | null;
  canEdit: boolean;
  closing: boolean;
  onClose: () => void;
}) {
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={session.state === 'ready' ? 'default' : 'secondary'}>
          {STATE_LABELS[session.state]}
        </Badge>
        <span className="text-muted-foreground">
          Abierto por {session.openedBy ?? '—'} · vence el {formatDateTime(session.expiresAt)}
        </span>
      </div>
      <p className="text-muted-foreground">Motivo: {session.reason}</p>

      {opened ? (
        <div className="space-y-2 rounded-md border p-3">
          <p>
            La configuración de WireGuard se ha descargado (<code>{opened.fileName}</code>). No se
            vuelve a enseñar: la clave privada no se guarda.
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => download(opened.fileName, opened.wireguardConfig)}
          >
            <Download className="size-4" />
            Descargarla otra vez
          </Button>
          <ol className="list-decimal space-y-1 pl-5 text-xs text-muted-foreground">
            <li>Ábrela con la app WireGuard del Mac («Importar túnel desde archivo»).</li>
            <li>Actívala cuando el equipo diga «Túnel listo».</li>
            <li>Entra con el comando de abajo. Al terminar, desactiva el túnel y cierra aquí.</li>
          </ol>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          La configuración de WireGuard solo se descarga al abrir. Si no la tienes, cierra y abre
          otra sesión.
        </p>
      )}

      {session.state === 'waiting' && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          Esperando a que el equipo levante el túnel (lo mira cada minuto).
        </p>
      )}
      {session.ssh && (
        <div className="space-y-2">
          <CopyLine label="Copiar el comando" text={session.ssh.command} />
          {session.ssh.knownHosts && (
            <>
              <p className="text-xs text-muted-foreground">
                Para comprobar que entras en este equipo, la línea de <code>known_hosts</code>:
              </p>
              <CopyLine label="Copiar la línea de known_hosts" text={session.ssh.knownHosts} />
            </>
          )}
        </div>
      )}
      {canEdit && (
        <DialogFooter>
          <Button variant="destructive" disabled={closing} onClick={onClose}>
            Cerrar ahora
          </Button>
        </DialogFooter>
      )}
    </div>
  );
}

/** Quien abre un acceso así vuelve a identificarse. */
function StepUpField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Código de verificación o contraseña</Label>
      <Input
        id={id}
        type="password"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <p className="text-xs text-muted-foreground">
        Si tienes la verificación en dos pasos, el código; si no, tu contraseña.
      </p>
    </div>
  );
}

/** La clave SSH del super admin: con ella se entra. */
function SshKeyField() {
  const key = useMaintenanceSshKey();
  const save = useSetMaintenanceSshKey();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const current = key.data?.sshPublicKey ?? null;
  const valid = SSH_PUBLIC_KEY_REGEX.test(value.trim());

  async function onSave() {
    try {
      await save.mutateAsync({ sshPublicKey: value.trim(), passwordOrCode: confirmation });
      setConfirmation('');
      setEditing(false);
      toast.success('Clave guardada.');
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  if (key.isLoading) return null;
  if (current && !editing) {
    return (
      <div className="space-y-1 text-xs">
        <p className="text-muted-foreground">Entrarás con tu clave SSH:</p>
        <div className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2">
          <code className="min-w-0 truncate">{current}</code>
          <Button
            size="sm"
            variant="link"
            className="h-auto p-0 text-xs"
            onClick={() => {
              setValue(current);
              setEditing(true);
            }}
          >
            Cambiar
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <Label htmlFor="maint-ssh-key">Tu clave pública SSH</Label>
      <Input
        id="maint-ssh-key"
        placeholder="ssh-ed25519 AAAA… tu@mac"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <p className="text-xs text-muted-foreground">
        En el Mac: <code>cat ~/.ssh/id_ed25519.pub</code> (si no tienes,{' '}
        <code>ssh-keygen -t ed25519</code>). Es la pública, la que termina en <code>.pub</code>.
      </p>
      <StepUpField id="maint-key-confirm" value={confirmation} onChange={setConfirmation} />
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={!valid || !confirmation || save.isPending}
          onClick={() => void onSave()}
        >
          Guardar clave
        </Button>
        {current && (
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancelar
          </Button>
        )}
      </div>
    </div>
  );
}
