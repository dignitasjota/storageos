'use client';

import { API_KEY_ROTATION_OVERLAP_HOURS, WEBHOOK_EVENT_LABELS } from '@storageos/shared';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import type {
  ApiKeyDto,
  ApiKeyScope,
  ApiKeyWithPlaintextDto,
  WebhookDto,
  WebhookEventType,
  WebhookWithSecretDto,
} from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import {
  EditWebhookDialog,
  SendWebhookTestDialog,
  WebhookEventsPicker,
} from '@/components/integrations/webhook-dialogs';
import { RetryFailedButton, WebhookHealthNotice } from '@/components/integrations/webhook-health';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ApiError } from '@/lib/auth/api';
import { env } from '@/lib/env';
import { formatDateTime } from '@/lib/format';
import {
  useApiKeys,
  useCreateApiKey,
  useCreateWebhook,
  useRevokeApiKey,
  useRevokeWebhook,
  useRotateApiKey,
  useRotateWebhookSecret,
  useWebhooks,
} from '@/lib/integrations/hooks';

const SCOPES: ApiKeyScope[] = [
  'invoices:read',
  'invoices:write',
  'contracts:read',
  'customers:read',
  'webhooks:trigger',
];

const SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'invoices:read': 'Leer facturas',
  'invoices:write': 'Crear y cambiar facturas',
  'contracts:read': 'Leer contratos',
  'customers:read': 'Leer inquilinos',
  'webhooks:trigger': 'Lanzar webhooks',
};

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.body.message : fallback;
}

export default function SettingsIntegrationsPage() {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Integraciones</h1>
        <p className="text-sm text-muted-foreground">
          Avisos a otros sistemas cuando pasa algo en tu cuenta (webhooks) y claves para la API.
        </p>
      </div>
      <Tabs defaultValue="api-keys" className="space-y-4">
        <TabsList>
          <TabsTrigger value="api-keys">Claves de API</TabsTrigger>
          <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
        </TabsList>
        <TabsContent value="api-keys">
          <ApiKeysSection />
        </TabsContent>
        <TabsContent value="webhooks">
          <WebhooksSection />
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ============================================================================
// API keys
// ============================================================================

function ApiKeysSection() {
  const { data, isLoading, isError, refetch } = useApiKeys();
  const revoke = useRevokeApiKey();
  const rotate = useRotateApiKey();
  const ask = useConfirm();
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<ApiKeyWithPlaintextDto | null>(null);

  async function onRotate(k: ApiKeyDto) {
    const ok = await ask({
      title: `¿Rotar la clave «${k.name}»?`,
      description: `Se crea una clave nueva con los mismos permisos. La actual sigue funcionando ${API_KEY_ROTATION_OVERLAP_HOURS} horas como mucho: cambia la clave en el programa que la usa antes de que pasen.`,
      confirmLabel: 'Rotar',
    });
    if (!ok) return;
    try {
      setRevealed(await rotate.mutateAsync(k.id));
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo rotar la clave.'));
    }
  }

  async function onRevoke(k: ApiKeyDto) {
    const ok = await ask({
      title: `¿Revocar la clave «${k.name}»?`,
      description:
        'Lo que la use dejará de funcionar al momento. No se puede deshacer: tendrás que crear otra.',
      confirmLabel: 'Revocar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await revoke.mutateAsync(k.id);
      toast.success('Clave revocada.');
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo revocar la clave.'));
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Claves de API</CardTitle>
            <CardDescription>
              Para que otro programa se conecte a tu cuenta. La clave completa solo se ve una vez,
              al crearla.
            </CardDescription>
          </div>
          <Button onClick={() => setCreating(true)}>Nueva clave</Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {isLoading ? (
            <p className="text-sm text-muted-foreground">Cargando…</p>
          ) : isError ? (
            <SectionError onRetry={() => void refetch()} />
          ) : data && data.length > 0 ? (
            <div className="space-y-2">
              {data.map((k) => (
                <ApiKeyRow
                  key={k.id}
                  item={k}
                  onRotate={() => void onRotate(k)}
                  onRevoke={() => void onRevoke(k)}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No tienes claves de API todavía.</p>
          )}
        </CardContent>

        <CreateApiKeyDialog
          open={creating}
          onOpenChange={setCreating}
          onCreated={(k) => setRevealed(k)}
        />

        <RevealedApiKeyDialog item={revealed} onClose={() => setRevealed(null)} />
      </Card>
      <ApiDocsCard />
    </div>
  );
}

const API_ENDPOINTS: Array<{ path: string; scope: ApiKeyScope; text: string }> = [
  { path: '/v1/integrations/customers', scope: 'customers:read', text: 'Inquilinos' },
  { path: '/v1/integrations/customers/{id}', scope: 'customers:read', text: 'Un inquilino' },
  { path: '/v1/integrations/contracts', scope: 'contracts:read', text: 'Contratos' },
  { path: '/v1/integrations/contracts/{id}', scope: 'contracts:read', text: 'Un contrato' },
  { path: '/v1/integrations/invoices', scope: 'invoices:read', text: 'Facturas emitidas' },
  { path: '/v1/integrations/invoices/{id}', scope: 'invoices:read', text: 'Una factura' },
  { path: '/v1/integrations/whoami', scope: 'invoices:read', text: 'Comprobar la clave' },
];

/** Cómo usar la API de lectura: direcciones, permisos, páginas y un ejemplo. */
function ApiDocsCard() {
  const base = env.apiUrl.replace(/\/$/, '');
  const curl = `curl -H "Authorization: Bearer sk_live_…" \\
  "${base}/v1/integrations/invoices?status=paid&limit=50"`;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Cómo usar la API</CardTitle>
        <CardDescription>
          Solo lectura. Cada clave ve los datos de tu negocio y solo lo que le hayas permitido.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="space-y-2">
          {API_ENDPOINTS.map((e) => (
            <div
              key={e.path}
              className="flex flex-col gap-1 rounded-md border p-2 sm:flex-row sm:items-center sm:justify-between"
            >
              <code className="break-all text-xs">GET {e.path}</code>
              <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {e.text}
                <Badge variant="outline" className="text-[10px]">
                  {SCOPE_LABELS[e.scope]}
                </Badge>
              </span>
            </div>
          ))}
        </div>
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          <li>
            Las listas van por páginas: la respuesta trae <code className="text-xs">data</code> y{' '}
            <code className="text-xs">nextCursor</code>; pásalo como{' '}
            <code className="text-xs">?cursor=</code> para la siguiente (
            <code className="text-xs">limit</code> hasta 100).
          </li>
          <li>
            Filtros: <code className="text-xs">updatedSince</code> (fecha ISO) en todas,{' '}
            <code className="text-xs">status</code> y <code className="text-xs">customerId</code> en
            contratos y facturas, <code className="text-xs">contractId</code> en facturas y{' '}
            <code className="text-xs">email</code> en inquilinos.
          </li>
          <li>
            Importes en euros sin redondeos raros, fechas{' '}
            <code className="text-xs">AAAA-MM-DD</code>. Las facturas en borrador no salen.
          </li>
          <li>
            Hasta 120 peticiones por minuto por clave. Si te pasas, la respuesta es 429 y la
            cabecera <code className="text-xs">Retry-After</code> dice cuántos segundos esperar.
          </li>
        </ul>
        <div className="space-y-1">
          <Label>Ejemplo</Label>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{curl}</pre>
        </div>
      </CardContent>
    </Card>
  );
}

function ApiKeyRow({
  item,
  onRotate,
  onRevoke,
}: {
  item: ApiKeyDto;
  onRotate: () => void;
  onRevoke: () => void;
}) {
  const revoked = !!item.revokedAt;
  const expired = !!item.expiresAt && new Date(item.expiresAt).getTime() <= Date.now();
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-2">
          <span className="font-medium">{item.name}</span>
          {revoked ? (
            <Badge variant="outline">Revocada</Badge>
          ) : expired ? (
            <Badge variant="outline">Caducada</Badge>
          ) : (
            <Badge>Activa</Badge>
          )}
        </div>
        <code className="truncate text-xs text-muted-foreground">{item.keyPrefix}…</code>
        {item.scopes.length > 0 ? (
          <div className="flex flex-wrap gap-1 pt-1">
            {(item.scopes as readonly string[]).map((s) => (
              <Badge key={s} variant={s === '*' ? 'secondary' : 'outline'} className="text-[10px]">
                {s === '*' ? 'Acceso total' : (SCOPE_LABELS[s as ApiKeyScope] ?? s)}
              </Badge>
            ))}
          </div>
        ) : null}
        <span className="text-xs text-muted-foreground">
          Creada {formatDateTime(item.createdAt)}
          {item.lastUsedAt ? ` · usada ${formatDateTime(item.lastUsedAt)}` : ' · sin uso'}
          {revoked
            ? ''
            : item.expiresAt
              ? ` · ${expired ? 'caducó' : 'caduca'} ${formatDateTime(item.expiresAt)}`
              : ' · no caduca'}
          {!revoked && !expired && item.rotatedAt ? ' (rotada)' : ''}
        </span>
      </div>
      {!revoked && !expired ? (
        <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
          {!item.rotatedAt ? (
            <Button variant="outline" size="sm" onClick={onRotate}>
              Rotar
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onRevoke}>
            Revocar
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function CreateApiKeyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCreated: (k: ApiKeyWithPlaintextDto) => void;
}) {
  const create = useCreateApiKey();
  const [name, setName] = useState('');
  // Hay que marcar al menos un permiso (el servidor rechaza una clave sin
  // ninguno). Por defecto, solo leer facturas.
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['invoices:read']);
  const [expiresInDays, setExpiresInDays] = useState('');

  const submit = async () => {
    if (!name.trim() || scopes.length === 0) return;
    try {
      const k = await create.mutateAsync({
        name: name.trim(),
        scopes,
        ...(expiresInDays ? { expiresInDays: Number(expiresInDays) } : {}),
      });
      onCreated(k);
      setName('');
      setScopes(['invoices:read']);
      setExpiresInDays('');
      onOpenChange(false);
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo crear la clave.'));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Nueva clave de API</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="api-key-name">Nombre</Label>
            <Input
              id="api-key-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Mi integración"
            />
          </div>
          <div className="space-y-2">
            <Label>Qué puede hacer</Label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {SCOPES.map((s) => {
                const checked = scopes.includes(s);
                return (
                  <label key={s} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(v) => {
                        const isOn = v === true;
                        setScopes((cur) => (isOn ? [...cur, s] : cur.filter((x) => x !== s)));
                      }}
                    />
                    <span>{SCOPE_LABELS[s]}</span>
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              Marca solo lo que vaya a necesitar el otro programa (al menos uno).
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="api-key-expiry">Caducidad</Label>
            <select
              id="api-key-expiry"
              className="h-10 w-full rounded-md border border-input bg-background px-3 text-base sm:text-sm"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
            >
              <option value="">No caduca</option>
              <option value="30">30 días</option>
              <option value="90">90 días</option>
              <option value="365">1 año</option>
            </select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={!name.trim() || scopes.length === 0 || create.isPending}
          >
            Crear
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RevealedApiKeyDialog({
  item,
  onClose,
}: {
  item: ApiKeyWithPlaintextDto | null;
  onClose: () => void;
}) {
  const copy = () => {
    if (item?.keyPlaintext) navigator.clipboard.writeText(item.keyPlaintext);
  };
  return (
    <Dialog open={!!item} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Clave creada</DialogTitle>
        </DialogHeader>
        <Alert>
          <AlertTitle>Guarda esta clave ahora</AlertTitle>
          <AlertDescription>
            No volverá a mostrarse. Si la pierdes, tendrás que revocarla y crear una nueva.
          </AlertDescription>
        </Alert>
        <div className="space-y-2">
          <Label>Clave</Label>
          <Input readOnly value={item?.keyPlaintext ?? ''} className="font-mono text-xs" />
          <Button variant="outline" size="sm" onClick={copy}>
            Copiar
          </Button>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Hecho</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// Webhooks
// ============================================================================

function WebhooksSection() {
  const { data, isLoading, isError, refetch } = useWebhooks();
  const revoke = useRevokeWebhook();
  const rotate = useRotateWebhookSecret();
  const ask = useConfirm();
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<WebhookWithSecretDto | null>(null);
  const [editing, setEditing] = useState<WebhookDto | null>(null);
  const [testing, setTesting] = useState<WebhookDto | null>(null);

  async function onRevoke(w: WebhookDto) {
    const ok = await ask({
      title: `¿Revocar el webhook «${w.name}»?`,
      description:
        'Dejará de recibir avisos al momento. No se puede deshacer: tendrás que crear otro.',
      confirmLabel: 'Revocar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await revoke.mutateAsync(w.id);
      toast.success('Webhook revocado.');
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo revocar el webhook.'));
    }
  }

  async function onRotate(w: WebhookDto) {
    const ok = await ask({
      title: '¿Renovar el secreto?',
      description:
        'Desde ahora los avisos se firman con el secreto nuevo: ponlo en tu sistema. Durante 24 horas llevan además la firma con el anterior en la cabecera X-Storageos-Signature-Previous.',
      confirmLabel: 'Renovar',
      destructive: true,
    });
    if (!ok) return;
    try {
      setRevealed(await rotate.mutateAsync(w.id));
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo renovar el secreto.'));
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div>
          <CardTitle>Webhooks</CardTitle>
          <CardDescription>
            Avisamos a tu dirección cada vez que pasa algo (una factura cobrada, un contrato
            firmado…), con una firma HMAC SHA-256 para que compruebes que somos nosotros. Si tu
            servidor no responde, se reintenta seis veces más a lo largo de un día. Si lleva un día
            fallando siempre, pausamos el webhook y te avisamos en la campana. Los envíos se guardan
            un tiempo limitado.
          </CardDescription>
        </div>
        <Button onClick={() => setCreating(true)}>Nuevo webhook</Button>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        ) : isError ? (
          <SectionError onRetry={() => void refetch()} />
        ) : data && data.length > 0 ? (
          <div className="space-y-2">
            {data.map((w) => (
              <WebhookRow
                key={w.id}
                item={w}
                onRevoke={() => void onRevoke(w)}
                onRotate={() => void onRotate(w)}
                onEdit={() => setEditing(w)}
                onTest={() => setTesting(w)}
              />
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No tienes webhooks todavía.</p>
        )}
      </CardContent>

      <CreateWebhookDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(w) => setRevealed(w)}
      />

      <RevealedWebhookDialog item={revealed} onClose={() => setRevealed(null)} />
      <EditWebhookDialog webhook={editing} onClose={() => setEditing(null)} />
      <SendWebhookTestDialog webhook={testing} onClose={() => setTesting(null)} />
    </Card>
  );
}

function WebhookRow({
  item,
  onRevoke,
  onRotate,
  onEdit,
  onTest,
}: {
  item: WebhookDto;
  onRevoke: () => void;
  onRotate: () => void;
  onEdit: () => void;
  onTest: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-md border p-3 text-sm lg:flex-row lg:items-center lg:justify-between">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-2">
          <span className="font-medium">{item.name}</span>
          {!item.isActive ? (
            <Badge variant="outline">Revocado</Badge>
          ) : item.pausedAt ? (
            <Badge variant="destructive">En pausa</Badge>
          ) : (
            <Badge>Activo</Badge>
          )}
        </div>
        <code className="break-all text-xs text-muted-foreground">{item.url}</code>
        <WebhookHealthNotice webhook={item} />
        <div className="flex flex-wrap gap-1 pt-1">
          {item.events.map((e) => (
            <Badge key={e} variant="outline" className="text-[10px]" title={e}>
              {WEBHOOK_EVENT_LABELS[e] ?? e}
            </Badge>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 lg:shrink-0 lg:justify-end">
        <Button variant="outline" size="sm" asChild>
          <Link href={`/settings/webhooks/${item.id}`}>Ver envíos</Link>
        </Button>
        <RetryFailedButton webhook={item} />
        {item.isActive ? (
          <>
            <Button variant="outline" size="sm" onClick={onTest}>
              Enviar prueba
            </Button>
            <Button variant="outline" size="sm" onClick={onEdit}>
              Editar
            </Button>
            <Button variant="outline" size="sm" onClick={onRotate}>
              Renovar secreto
            </Button>
            <Button variant="outline" size="sm" onClick={onRevoke}>
              Revocar
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function CreateWebhookDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCreated: (w: WebhookWithSecretDto) => void;
}) {
  const create = useCreateWebhook();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<WebhookEventType[]>([]);

  const submit = async () => {
    if (!name.trim() || !url.trim() || events.length === 0) return;
    try {
      const w = await create.mutateAsync({ name: name.trim(), url: url.trim(), events });
      onCreated(w);
      setName('');
      setUrl('');
      setEvents([]);
      onOpenChange(false);
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo crear el webhook.'));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Nuevo webhook</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="wh-name">Nombre</Label>
            <Input id="wh-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="wh-url">Dirección (https)</Label>
            <Input
              id="wh-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mi-app.com/webhooks/trasteros"
            />
          </div>
          <div className="space-y-2">
            <Label>Eventos suscritos</Label>
            <WebhookEventsPicker value={events} onChange={setEvents} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancelar
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={!name.trim() || !url.trim() || events.length === 0 || create.isPending}
          >
            Crear
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RevealedWebhookDialog({
  item,
  onClose,
}: {
  item: WebhookWithSecretDto | null;
  onClose: () => void;
}) {
  const copy = () => {
    if (item?.secret) navigator.clipboard.writeText(item.secret);
  };
  return (
    <Dialog open={!!item} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Secreto del webhook</DialogTitle>
        </DialogHeader>
        <Alert>
          <AlertTitle>Guarda este secreto ahora</AlertTitle>
          <AlertDescription>
            Lo necesitarás para verificar el HMAC SHA-256 de cada llamada. No volverá a mostrarse.
          </AlertDescription>
        </Alert>
        <div className="space-y-2">
          <Label>Secreto para la firma</Label>
          <Input readOnly value={item?.secret ?? ''} className="font-mono text-xs" />
          <Button variant="outline" size="sm" onClick={copy}>
            Copiar
          </Button>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Hecho</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
