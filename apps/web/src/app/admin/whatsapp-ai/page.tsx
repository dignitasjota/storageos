'use client';

import {
  type PlatformWhatsappAiDto,
  WHATSAPP_AI_PROVIDERS,
  type WhatsappAiProvider,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import {
  useAdminWhatsappAi,
  useTestAdminWhatsappAi,
  useUpdateAdminWhatsappAi,
} from '@/lib/admin/whatsapp-ai-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

/**
 * IA del asistente de WhatsApp de la plataforma (distinta de la del asistente
 * del panel). La usan los tenants con el extra de WhatsApp en modo «IA de
 * TrasterOS», hasta su límite de respuestas al mes.
 */
export default function AdminWhatsappAiPage() {
  const canEdit = useIsSuperadmin();
  const ask = useConfirm();
  const settings = useAdminWhatsappAi();
  const update = useUpdateAdminWhatsappAi();
  const test = useTestAdminWhatsappAi();

  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState<WhatsappAiProvider>('anthropic');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [limit, setLimit] = useState('');
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState<string | null>(null);

  function fill(data: PlatformWhatsappAiDto) {
    setEnabled(data.enabled);
    setProvider(data.provider);
    setModel(data.model);
    setBaseUrl(data.baseUrl ?? '');
    setLimit(data.monthlyReplyLimit === null ? '' : String(data.monthlyReplyLimit));
  }

  const loaded = useRef(false);
  useEffect(() => {
    if (!settings.data || loaded.current) return;
    loaded.current = true;
    fill(settings.data);
  }, [settings.data]);

  const preset = WHATSAPP_AI_PROVIDERS.find((p) => p.value === provider);

  if (settings.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  // Sin los datos guardados no se pinta el formulario: guardarlo vacío
  // apagaría la IA y borraría lo configurado.
  const data = settings.data;
  if (!data) {
    return <AdminError onRetry={() => void settings.refetch()} />;
  }

  // La clave guardada solo vale para el proveedor y la URL con que se escribió.
  const needsKey =
    !!data.keyLast4 &&
    !apiKey.trim() &&
    (provider !== data.provider ||
      (provider === 'openai_compatible' &&
        baseUrl.trim().replace(/\/+$/, '') !== (data.baseUrl ?? '').replace(/\/+$/, '')));
  const limitValue = limit.trim() === '' ? null : Number(limit);
  const limitInvalid =
    limitValue !== null &&
    (!Number.isInteger(limitValue) || limitValue < 0 || limitValue > 100_000);
  const written = {
    provider,
    model: model.trim(),
    baseUrl: provider === 'openai_compatible' ? baseUrl.trim() : '',
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  };

  async function save() {
    if (limitValue === 0 && data?.monthlyReplyLimit !== 0) {
      const ok = await ask({
        title: '¿Bloquear la IA de TrasterOS para todos?',
        description:
          'Con 0 respuestas al mes, ningún tenant podrá usar la IA de la plataforma (salvo los que tengan un límite propio en su ficha). Para no poner tope, deja el campo vacío.',
        confirmLabel: 'Guardar con 0',
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      const saved = await update.mutateAsync({
        ...written,
        enabled,
        monthlyReplyLimit: limitValue,
      });
      setApiKey('');
      fill(saved);
      toast.success('IA de WhatsApp guardada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function removeKey() {
    const ok = await ask({
      title: '¿Quitar la clave de API?',
      description:
        'La IA de la plataforma se apaga y los asistentes sin clave propia dejan de responder.',
      confirmLabel: 'Quitar la clave',
      destructive: true,
    });
    if (!ok) return;
    try {
      const saved = await update.mutateAsync({ removeKey: true });
      setApiKey('');
      fill(saved);
      toast.success('Clave quitada. La IA de la plataforma queda apagada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar.');
    }
  }

  async function runTest(withMessage = false) {
    try {
      setReply(null);
      const r = await test.mutateAsync({
        ...written,
        ...(withMessage ? { message: message.trim() } : {}),
      });
      if (!r.ok) toast.error(r.error ?? 'No funciona.');
      else if (withMessage) setReply(r.sample ?? '');
      else toast.success(`Funciona. Respuesta: «${r.sample ?? ''}»`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo probar.');
    }
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">IA de WhatsApp</h1>
        <p className="text-sm text-muted-foreground">
          La IA con la que responde el asistente de WhatsApp de los tenants (distinta de la del
          asistente del panel). Cada tenant la usa hasta su límite de respuestas al mes; pasado el
          límite, si tiene su propia clave, se cambia sola a la suya. El modo de cada tenant se
          cambia en su ficha.
        </p>
      </div>

      {data.health.failingSince && (
        <div
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 p-4 text-sm text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          <p className="font-medium">
            La IA de la plataforma está fallando desde el {formatDateTime(data.health.failingSince)}
            .
          </p>
          {data.health.lastError && <p className="mt-1 break-words">{data.health.lastError}</p>}
          <p className="mt-1">
            Las conversaciones que no puede contestar pasan al equipo de cada negocio.
          </p>
        </div>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Quién la usa</CardTitle>
          <CardDescription>
            Tenants con número de WhatsApp activo y respuestas de este mes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <Stat label="Con número activo" value={data.usage.tenantsWithNumber} />
            <Stat label="Con el asistente activo" value={data.usage.assistantEnabled} />
            <Stat
              label="Con la IA de TrasterOS / con su clave"
              value={`${data.usage.onPlatformKey} / ${data.usage.onOwnKey}`}
            />
            <Stat label="Sin ninguna IA (no responden)" value={data.usage.withoutAi} />
            <Stat
              label="Respuestas con la IA de TrasterOS"
              value={data.usage.platformRepliesThisMonth}
            />
            <Stat
              label="Respuestas con claves de los tenants"
              value={data.usage.ownRepliesThisMonth}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {data.health.lastOkAt
              ? `Última respuesta correcta de la IA de la plataforma: ${formatDateTime(data.health.lastOkAt)}.`
              : 'Todavía no hay ninguna respuesta correcta con esta configuración.'}
            {!data.health.failingSince && data.health.lastErrorAt
              ? ` Último fallo: ${formatDateTime(data.health.lastErrorAt)}.`
              : ''}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Proveedor y clave</CardTitle>
          <CardDescription>
            Los mensajes de los clientes (nombre, teléfono y lo que escriben) se envían al
            proveedor. Si está fuera de la UE, recógelo en la política de privacidad y en el
            contrato de encargo con los tenants.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Proveedor</Label>
              <Select
                value={provider}
                onValueChange={(v) => {
                  setProvider(v as WhatsappAiProvider);
                  const p = WHATSAPP_AI_PROVIDERS.find((x) => x.value === v);
                  if (p?.defaultModel) setModel(p.defaultModel);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WHATSAPP_AI_PROVIDERS.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wa-ai-model">Modelo</Label>
              <Input
                id="wa-ai-model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={preset?.defaultModel || 'Nombre del modelo'}
                className="text-base sm:text-sm"
              />
            </div>
          </div>
          {provider === 'openai_compatible' && (
            <div className="space-y-1.5">
              <Label htmlFor="wa-ai-url">URL de la API</Label>
              <Input
                id="wa-ai-url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.proveedor.com/v1"
                className="text-base sm:text-sm"
              />
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="wa-ai-key">Clave de API</Label>
            <Input
              id="wa-ai-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                data.keyLast4
                  ? `Guardada (termina en ${data.keyLast4}). Escribe otra para cambiarla.`
                  : 'Pega aquí la clave'
              }
              className="text-base sm:text-sm"
            />
            {needsKey && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Has cambiado de proveedor o de URL: vuelve a escribir la clave. La guardada no se
                envía a otro servidor.
              </p>
            )}
            {data.keyLast4 && canEdit && (
              <Button
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={() => void removeKey()}
                disabled={update.isPending}
              >
                Quitar la clave
              </Button>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-ai-limit">Respuestas al mes por tenant</Label>
            <Input
              id="wa-ai-limit"
              type="number"
              min={0}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              placeholder="Sin tope"
              aria-invalid={limitInvalid}
              className="w-40 text-base sm:text-sm"
            />
            <p className="text-xs text-muted-foreground">
              Se puede cambiar por tenant en su ficha. Vacío = sin tope; 0 = bloqueado (solo
              responden quienes tengan su propia clave).
            </p>
            {limitInvalid && (
              <p className="text-xs text-destructive">Escribe un número entero entre 0 y 100000.</p>
            )}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
            Activar la IA de WhatsApp de la plataforma
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void save()}
              disabled={update.isPending || !canEdit || needsKey || limitInvalid}
            >
              {update.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
              Guardar
            </Button>
            <Button
              variant="outline"
              onClick={() => void runTest()}
              disabled={test.isPending || !canEdit || needsKey}
            >
              {test.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
              Probar
            </Button>
          </div>
          <div className="space-y-2 border-t pt-4">
            <Label htmlFor="wa-ai-msg">Probar como si escribiera un cliente</Label>
            <Textarea
              id="wa-ai-msg"
              rows={2}
              value={message}
              maxLength={1000}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Hola, ¿cuánto cuesta un trastero de 4 m²?"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={test.isPending || !canEdit || needsKey || !message.trim()}
              onClick={() => void runTest(true)}
            >
              Enviar
            </Button>
            {reply !== null && (
              <p className="max-w-md whitespace-pre-wrap rounded-2xl rounded-tl-sm bg-emerald-50 p-3 text-sm text-emerald-950 dark:bg-emerald-950 dark:text-emerald-100">
                {reply}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              «Probar» y «Enviar» usan lo que hay escrito arriba, aunque no esté guardado. Con un
              negocio de ejemplo (no con los datos de ningún tenant).
            </p>
          </div>
        </CardContent>
      </Card>
      {!canEdit && (
        <p className="text-sm text-muted-foreground">
          Solo un super admin puede cambiar o probar estos ajustes.
        </p>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold">{value}</p>
    </div>
  );
}
