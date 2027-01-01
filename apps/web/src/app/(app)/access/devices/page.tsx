'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type AccessDeviceDto,
  type AccessDeviceTypeValue,
  type AccessDeviceWithKeyDto,
  type CreateDeviceInput,
  CreateDeviceSchema,
  type LockProviderValue,
  type UpdateDeviceInput,
} from '@storageos/shared';
import { type ColumnDef } from '@tanstack/react-table';
import {
  Copy,
  DoorClosed,
  DoorOpen,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCw,
  Signal,
  Trash2,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';

import { GatewayStatus } from '@/components/access/gateway-status';
import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { DataTable } from '@/components/data-table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useCreateDevice,
  useDeleteDevice,
  useCloseDevice,
  useOpenDevice,
  useDevices,
  usePingDevice,
  useRegenerateApiKey,
  useTestDeviceConnection,
  useUpdateDevice,
} from '@/lib/access/hooks';
import { ApiError } from '@/lib/auth/api';
import { useHasPermission } from '@/lib/auth/hooks';
import { useFacilities, useUnits } from '@/lib/facilities/hooks';
import { useFacilityFilterState } from '@/lib/facilities/store';
import { formatDateTime } from '@/lib/format';

const TYPE_LABELS: Record<AccessDeviceTypeValue, string> = {
  door: 'Puerta principal',
  unit_lock: 'Cerradura trastero',
  gate: 'Cancela / verja',
  other: 'Otro',
};

const TYPE_ICONS: Record<AccessDeviceTypeValue, React.ElementType> = {
  door: DoorOpen,
  unit_lock: Lock,
  gate: DoorOpen,
  other: Signal,
};

/** Cómo habla el sistema con cada equipo, en palabras. */
const PROVIDER_LABELS: Record<LockProviderValue, string> = {
  http: 'Controlador por internet',
  mqtt: 'Cerradura conectada por MQTT',
  stub: 'Simulador (solo para pruebas)',
};

/** Qué hace falta para cada equipo. */
const PROVIDER_HINTS: Record<LockProviderValue, string> = {
  http: 'Un controlador que abre al recibir una orden firmada por internet (Shelly, ESP32, Home Assistant…).',
  mqtt: 'Cerradura que escucha órdenes en un canal MQTT.',
  stub: 'No abre nada de verdad: sirve para probar.',
};

/** Conexión directa a un Dahua, anterior al gateway. Ya no funciona. */
const RETIRED_PROVIDER = 'dahua';

const PROVIDERS = (Object.keys(PROVIDER_LABELS) as LockProviderValue[]).filter(
  (p) => p !== 'stub' || process.env.NODE_ENV !== 'production',
);

export default function DevicesPage() {
  const canManage = useHasPermission('access:manage');
  const [facilityId, setFacilityId] = useFacilityFilterState();
  const [type, setType] = useState<AccessDeviceTypeValue | undefined>();
  const [onlineFilter, setOnlineFilter] = useState<'all' | 'online' | 'offline'>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [revealed, setRevealed] = useState<AccessDeviceWithKeyDto | null>(null);
  const [regenerateTarget, setRegenerateTarget] = useState<AccessDeviceDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AccessDeviceDto | null>(null);
  const [editTarget, setEditTarget] = useState<AccessDeviceDto | null>(null);

  const devices = useDevices({
    ...(facilityId ? { facilityId } : {}),
    ...(type ? { type } : {}),
  });
  const ping = usePingDevice();
  const openDevice = useOpenDevice();
  const askOpen = useConfirm();
  const closeDevice = useCloseDevice();

  const filteredDevices = (devices.data ?? []).filter((d) => {
    if (onlineFilter === 'online') return d.isOnline;
    if (onlineFilter === 'offline') return !d.isOnline;
    return true;
  });

  async function handlePing(device: AccessDeviceDto) {
    try {
      const res = await ping.mutateAsync(device.id);
      if (!res.supported) {
        toast.warning(`${device.name} no permite comprobar la conexión sin abrir.`);
      } else if (res.online) {
        toast.success(`${device.name} está conectado.`);
      } else {
        toast.error(`${device.name} no responde.`);
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function handleOpen(device: AccessDeviceDto) {
    const ok = await askOpen({
      title: `¿Abrir ${device.name} ahora?`,
      description: 'La puerta se abrirá a distancia.',
      confirmLabel: 'Abrir',
    });
    if (!ok) return;
    try {
      const res = await openDevice.mutateAsync(device.id);
      if (res.dispatched) toast.success(`Comando de apertura enviado a ${device.name}.`);
      else toast.error(`No se pudo abrir ${device.name}${res.message ? `: ${res.message}` : ''}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function handleClose(device: AccessDeviceDto) {
    try {
      const res = await closeDevice.mutateAsync(device.id);
      if (res.dispatched) toast.success(`Comando de cierre enviado a ${device.name}.`);
      else if (res.message === 'close_not_supported')
        toast.warning(`${device.name} no admite cierre remoto (solo apertura).`);
      else toast.error(`No se pudo cerrar ${device.name}${res.message ? `: ${res.message}` : ''}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  const columns: ColumnDef<AccessDeviceDto>[] = [
    {
      accessorKey: 'isOnline',
      header: '',
      cell: ({ row }) => (
        <span
          className={`inline-block size-2.5 rounded-full ${
            row.original.isOnline ? 'bg-green-500' : 'bg-slate-300'
          }`}
          aria-label={row.original.isOnline ? 'Conectado' : 'Sin conexión'}
        />
      ),
    },
    {
      accessorKey: 'name',
      header: 'Nombre',
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    {
      accessorKey: 'type',
      header: 'Tipo',
      cell: ({ row }) => {
        const Icon = TYPE_ICONS[row.original.type];
        return (
          <div className="flex items-center gap-1.5 text-sm">
            <Icon className="size-4 text-muted-foreground" />
            <span>{TYPE_LABELS[row.original.type]}</span>
          </div>
        );
      },
    },
    {
      accessorKey: 'facilityName',
      header: 'Local',
      cell: ({ row }) => row.original.facilityName,
    },
    {
      accessorKey: 'unitCode',
      header: 'Trastero',
      cell: ({ row }) => row.original.unitCode ?? '—',
    },
    {
      accessorKey: 'hardwareId',
      header: 'Identificador',
      cell: ({ row }) =>
        row.original.provider === 'gateway' ? (
          <span className="text-xs text-muted-foreground">Por el gateway</span>
        ) : (
          <span className="font-mono text-xs">{row.original.hardwareId}</span>
        ),
    },
    {
      accessorKey: 'lastSeenAt',
      header: 'Última conexión',
      cell: ({ row }) => (row.original.lastSeenAt ? formatDateTime(row.original.lastSeenAt) : '—'),
    },
    {
      accessorKey: 'isActive',
      header: 'Estado',
      cell: ({ row }) =>
        row.original.isActive ? (
          <Badge variant="default">Activo</Badge>
        ) : (
          <Badge variant="outline">
            {row.original.provider === RETIRED_PROVIDER ? 'Conexión retirada' : 'Inactivo'}
          </Badge>
        ),
    },
    {
      id: 'actions',
      header: '',
      cell: ({ row }) => {
        const device = row.original;
        // La conexión de una puerta de gateway la lleva TrasterOS.
        const viaGateway = device.provider === 'gateway';
        if (!canManage) return null;
        return (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Acciones">
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setEditTarget(device)}>
                <Pencil className="mr-2 h-4 w-4" />
                Editar
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => handleOpen(device)} disabled={openDevice.isPending}>
                <DoorOpen className="mr-2 h-4 w-4" />
                Abrir
              </DropdownMenuItem>
              {!viaGateway && (
                <DropdownMenuItem
                  onClick={() => handleClose(device)}
                  disabled={closeDevice.isPending}
                >
                  <DoorClosed className="mr-2 h-4 w-4" />
                  Cerrar
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => handlePing(device)} disabled={ping.isPending}>
                <Signal className="mr-2 h-4 w-4" />
                Comprobar conexión
              </DropdownMenuItem>
              {!viaGateway && (
                <>
                  <DropdownMenuItem onClick={() => setRegenerateTarget(device)}>
                    <RotateCw className="mr-2 h-4 w-4" />
                    Nueva clave del dispositivo
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => setDeleteTarget(device)}
                    className="text-red-600 focus:text-red-600"
                  >
                    <Trash2 className="mr-2 h-4 w-4" />
                    Eliminar
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        );
      },
    },
  ];

  if (devices.isLoading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <FacilityFilter value={facilityId} onChange={setFacilityId} />
        <Select
          value={type ?? 'all'}
          onValueChange={(v) => setType(v === 'all' ? undefined : (v as AccessDeviceTypeValue))}
        >
          <SelectTrigger className="w-[200px]">
            <SelectValue placeholder="Tipo" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todos los tipos</SelectItem>
            {(Object.keys(TYPE_LABELS) as AccessDeviceTypeValue[]).map((t) => (
              <SelectItem key={t} value={t}>
                {TYPE_LABELS[t]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={onlineFilter}
          onValueChange={(v) => setOnlineFilter(v as 'all' | 'online' | 'offline')}
        >
          <SelectTrigger className="w-[160px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Con y sin conexión</SelectItem>
            <SelectItem value="online">Conectados</SelectItem>
            <SelectItem value="offline">Sin conexión</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <GatewayStatus facilityId={facilityId} canManage={canManage} />

      {devices.isError && !devices.data ? (
        <SectionError onRetry={() => void devices.refetch()} />
      ) : (
        <DataTable
          columns={columns}
          data={filteredDevices}
          isLoading={devices.isLoading}
          searchPlaceholder="Buscar por nombre..."
          guide="accesos"
          emptyText="Conecta tus puertas y cerraduras para abrir a distancia y registrar quién entra."
          toolbarRight={
            canManage ? (
              <Button onClick={() => setCreateOpen(true)}>
                <Plus className="mr-1 h-4 w-4" /> Nuevo dispositivo
              </Button>
            ) : null
          }
        />
      )}

      {editTarget && <DeviceDialog device={editTarget} onClose={() => setEditTarget(null)} />}

      {createOpen && (
        <DeviceDialog
          onClose={() => setCreateOpen(false)}
          onRevealed={(dto) => {
            setRevealed(dto);
            setCreateOpen(false);
          }}
        />
      )}

      {regenerateTarget && (
        <RegenerateKeyDialog
          device={regenerateTarget}
          onClose={() => setRegenerateTarget(null)}
          onRevealed={(dto) => {
            setRevealed(dto);
            setRegenerateTarget(null);
          }}
        />
      )}

      {deleteTarget && (
        <DeleteDeviceDialog device={deleteTarget} onClose={() => setDeleteTarget(null)} />
      )}

      {revealed && <RevealedKeyDialog device={revealed} onClose={() => setRevealed(null)} />}
    </div>
  );
}

function FacilityFilter({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (v: string | undefined) => void;
}) {
  const facilities = useFacilities();
  return (
    <Select value={value ?? 'all'} onValueChange={(v) => onChange(v === 'all' ? undefined : v)}>
      <SelectTrigger className="w-[220px]">
        <SelectValue placeholder="Local" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">Todos los locales</SelectItem>
        {(facilities.data ?? []).map((f) => (
          <SelectItem key={f.id} value={f.id}>
            {f.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// ============================================================================
// Create / edit device
// ============================================================================

function DeviceDialog({
  device,
  onClose,
  onRevealed,
}: {
  device?: AccessDeviceDto;
  onClose: () => void;
  onRevealed?: (dto: AccessDeviceWithKeyDto) => void;
}) {
  const create = useCreateDevice();
  const update = useUpdateDevice(device?.id);
  const ask = useConfirm();
  const facilities = useFacilities();
  const [isActive, setIsActive] = useState(device?.isActive ?? true);
  const viaGateway = device?.provider === 'gateway';
  const known = PROVIDERS.find((p) => p === device?.provider);

  const form = useForm<CreateDeviceInput>({
    resolver: zodResolver(CreateDeviceSchema),
    defaultValues: {
      facilityId: device?.facilityId ?? '',
      type: device?.type ?? 'door',
      name: device?.name ?? '',
      hardwareId: device?.hardwareId ?? '',
      metadata: {},
      ...(device?.unitId ? { unitId: device.unitId } : {}),
      ...(known ? { provider: known } : {}),
      ...(device?.mqttTopic ? { mqttTopic: device.mqttTopic } : {}),
      ...(device?.controlUrl ? { controlUrl: device.controlUrl } : {}),
    },
  });
  const facilityId = form.watch('facilityId');
  const type = form.watch('type');
  const provider = form.watch('provider');
  const units = useUnits(facilityId ? { facilityId } : {});
  const test = useTestDeviceConnection();

  async function testConnection() {
    const values = form.getValues();
    if (!values.provider || !values.controlUrl) {
      toast.error('Indica la dirección del equipo.');
      return;
    }
    try {
      const res = await test.mutateAsync({
        provider: values.provider,
        controlUrl: values.controlUrl,
        ...(values.controlSecret ? { controlSecret: values.controlSecret } : {}),
      });
      if (res.message) toast.error(res.message);
      else if (res.online) toast.success('El equipo responde. No se ha abierto nada.');
      else toast.error('El equipo no responde.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido comprobar.');
    }
  }

  async function onSubmit(values: CreateDeviceInput) {
    try {
      const unitId = values.type === 'unit_lock' ? values.unitId : undefined;
      if (device) {
        const common = { type: values.type, name: values.name, isActive, unitId: unitId ?? null };
        if (viaGateway) {
          await update.mutateAsync(common);
          toast.success('Puerta actualizada.');
          onClose();
          return;
        }
        const input: UpdateDeviceInput = {
          ...common,
          facilityId: values.facilityId,
          hardwareId: values.hardwareId,
          // Sin elegir otra, una conexión retirada se queda como estaba.
          ...(values.provider || device.provider !== RETIRED_PROVIDER
            ? { provider: values.provider ?? null }
            : {}),
          mqttTopic: values.mqttTopic ?? '',
          controlUrl: values.controlUrl ?? null,
          ...(values.controlSecret ? { controlSecret: values.controlSecret } : {}),
        };
        await update.mutateAsync(input);
        toast.success('Dispositivo actualizado.');
        onClose();
        return;
      }
      const input: CreateDeviceInput = {
        facilityId: values.facilityId,
        type: values.type,
        name: values.name,
        hardwareId: values.hardwareId,
        metadata: values.metadata ?? {},
        ...(unitId ? { unitId } : {}),
        ...(values.provider ? { provider: values.provider } : {}),
        ...(values.mqttTopic ? { mqttTopic: values.mqttTopic } : {}),
        ...(values.controlUrl ? { controlUrl: values.controlUrl } : {}),
        ...(values.controlSecret ? { controlSecret: values.controlSecret } : {}),
      };
      let dto: AccessDeviceWithKeyDto;
      try {
        dto = await create.mutateAsync(input);
      } catch (err) {
        // Con gateway, los PIN de 4 cifras no abren una cerradura que lee el PIN solo.
        if (!(err instanceof ApiError) || err.body.code !== 'keypad_pins_exist') throw err;
        const ok = await ask({
          title: 'Esta cerradura no aceptará los PIN actuales',
          description: err.body.message,
          confirmLabel: 'Darla de alta igualmente',
        });
        if (!ok) return;
        dto = await create.mutateAsync({ ...input, acceptKeypadPins: true });
      }
      toast.success('Dispositivo creado.');
      onRevealed?.(dto);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{device ? `Editar ${device.name}` : 'Nuevo dispositivo'}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form className="space-y-3" onSubmit={form.handleSubmit(onSubmit)} noValidate>
            {!viaGateway && (
              <FormField
                control={form.control}
                name="facilityId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Local</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value ?? ''}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Selecciona local" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {(facilities.data ?? []).map((f) => (
                          <SelectItem key={f.id} value={f.id}>
                            {f.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="type"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Tipo</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value ?? 'door'}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {(Object.keys(TYPE_LABELS) as AccessDeviceTypeValue[]).map((t) => (
                          <SelectItem key={t} value={t}>
                            {TYPE_LABELS[t]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Nombre</FormLabel>
                    <FormControl>
                      <Input {...field} value={field.value ?? ''} placeholder="Puerta entrada" />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            {type === 'unit_lock' && (
              <FormField
                control={form.control}
                name="unitId"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Trastero de esta cerradura</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value ?? ''}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue
                            placeholder={facilityId ? 'Elige el trastero' : 'Elige antes el local'}
                          />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {(facilityId ? (units.data?.items ?? []) : []).map((u) => (
                          <SelectItem key={u.id} value={u.id}>
                            {u.code}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            {!viaGateway && (
              <>
                <FormField
                  control={form.control}
                  name="hardwareId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Identificador del equipo</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          value={field.value ?? ''}
                          placeholder="Ej: ESP32-A1B2C3"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="provider"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Tipo de equipo</FormLabel>
                      <Select value={field.value ?? ''} onValueChange={field.onChange}>
                        <FormControl>
                          <SelectTrigger>
                            <SelectValue placeholder="El de por defecto de la instalación" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          {PROVIDERS.map((p) => (
                            <SelectItem key={p} value={p}>
                              {PROVIDER_LABELS[p]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {provider && (
                        <p className="text-xs text-muted-foreground">{PROVIDER_HINTS[provider]}</p>
                      )}
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </>
            )}
            {provider === 'mqtt' && (
              <FormField
                control={form.control}
                name="mqttTopic"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Canal MQTT</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        value={field.value ?? ''}
                        placeholder="storageos/devices/door-01"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            {provider === 'http' && (
              <>
                <FormField
                  control={form.control}
                  name="controlUrl"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Dirección del equipo</FormLabel>
                      <FormControl>
                        <Input
                          value={field.value ?? ''}
                          onChange={(e) => field.onChange(e.target.value || undefined)}
                          placeholder="https://cerradura.tudominio.com/abrir"
                        />
                      </FormControl>
                      <p className="text-xs text-muted-foreground">
                        Tiene que poder alcanzarse desde internet.
                      </p>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="controlSecret"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Clave de firma</FormLabel>
                      <FormControl>
                        <Input
                          type="password"
                          autoComplete="new-password"
                          value={field.value ?? ''}
                          onChange={(e) => field.onChange(e.target.value || undefined)}
                          placeholder={
                            device?.hasControlSecret
                              ? 'Déjalo vacío para conservar la actual'
                              : 'Mínimo 8 caracteres'
                          }
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={test.isPending}
                  onClick={() => void testConnection()}
                >
                  {test.isPending ? 'Comprobando...' : 'Probar conexión (no abre)'}
                </Button>
              </>
            )}
            {device && (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={isActive} onCheckedChange={(v) => setIsActive(v === true)} />
                Activo
              </label>
            )}
            {viaGateway && !isActive && (
              <p className="text-xs text-muted-foreground">
                El gateway quitará sus códigos: dejará de abrir con PIN y con tarjeta.
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancelar
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                {form.formState.isSubmitting ? 'Guardando...' : device ? 'Guardar' : 'Crear'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// Regenerate API key
// ============================================================================

function RegenerateKeyDialog({
  device,
  onClose,
  onRevealed,
}: {
  device: AccessDeviceDto;
  onClose: () => void;
  onRevealed: (dto: AccessDeviceWithKeyDto) => void;
}) {
  const regenerate = useRegenerateApiKey();

  async function handleRegenerate() {
    try {
      const dto = await regenerate.mutateAsync(device.id);
      toast.success('Clave nueva generada.');
      onRevealed(dto);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Nueva clave del dispositivo</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          La clave actual de <strong>{device.name}</strong> dejará de funcionar. Tendrás que
          configurar el equipo con la nueva.
        </p>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="button" onClick={handleRegenerate} disabled={regenerate.isPending}>
            {regenerate.isPending ? 'Generando...' : 'Generar clave nueva'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// Delete device
// ============================================================================

function DeleteDeviceDialog({ device, onClose }: { device: AccessDeviceDto; onClose: () => void }) {
  const del = useDeleteDevice();

  async function handleDelete() {
    try {
      await del.mutateAsync(device.id);
      toast.success('Dispositivo eliminado.');
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Eliminar dispositivo</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          ¿Seguro que quieres eliminar <strong>{device.name}</strong>? Esta acción es irreversible.
        </p>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={handleDelete}
            disabled={del.isPending}
          >
            {del.isPending ? 'Eliminando...' : 'Eliminar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// Revealed API key (shown after create / regenerate)
// ============================================================================

function RevealedKeyDialog({
  device,
  onClose,
}: {
  device: AccessDeviceWithKeyDto;
  onClose: () => void;
}) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(device.revealedApiKey);
      toast.success('Copiado al portapapeles.');
    } catch {
      toast.error('No se pudo copiar.');
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Clave del dispositivo</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-md border bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
            Guarda esta clave ahora. <strong>No se mostrará otra vez.</strong>
          </div>
          <div className="flex items-center gap-2 rounded-md border bg-muted/40 p-3 font-mono text-sm">
            <span className="flex-1 break-all">{device.revealedApiKey}</span>
            <Button type="button" size="icon" variant="ghost" onClick={copy} aria-label="Copiar">
              <Copy className="h-4 w-4" />
            </Button>
          </div>
          <div className="text-xs text-muted-foreground">
            Dispositivo: <strong>{device.name}</strong> · Identificador:{' '}
            <span className="font-mono">{device.hardwareId}</span>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            <X className="mr-1 h-4 w-4" />
            Cerrar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
