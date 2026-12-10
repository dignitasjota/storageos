'use client';

import {
  type PlatformWhatsappAiDto,
  WHATSAPP_AI_PROVIDERS,
  type WhatsappAiProvider,
  type WhatsappAiTestResultDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { count, money, parseDecimal } from './shared';

import { Button } from '@/components/ui/button';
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
import { useTestAdminWhatsappAi } from '@/lib/admin/whatsapp-ai-hooks';
import { ApiError } from '@/lib/auth/api';

interface StoredConnection {
  provider: WhatsappAiProvider;
  model: string;
  baseUrl: string | null;
  keyLast4: string | null;
}

const presetOf = (provider: WhatsappAiProvider) =>
  WHATSAPP_AI_PROVIDERS.find((p) => p.value === provider);

/** Lo escrito en el formulario de una conexión (principal o respaldo). */
export function useConnectionDraft(data: PlatformWhatsappAiDto, stored: StoredConnection) {
  const priceOf = (model: string) =>
    data.modelPrices.find((p) => p.model.toLowerCase() === model.trim().toLowerCase());
  const asText = (n: number | undefined) => (n === undefined ? '' : String(n).replace('.', ','));

  const [provider, setProvider] = useState(stored.provider);
  const [model, setModelText] = useState(stored.model);
  const [baseUrl, setBaseUrl] = useState(stored.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [inPrice, setInPrice] = useState(asText(priceOf(stored.model)?.inputPerMTokUsd));
  const [outPrice, setOutPrice] = useState(asText(priceOf(stored.model)?.outputPerMTokUsd));

  function setModel(next: string) {
    setModelText(next);
    setInPrice(asText(priceOf(next)?.inputPerMTokUsd));
    setOutPrice(asText(priceOf(next)?.outputPerMTokUsd));
  }

  const effectiveModel = model.trim() || presetOf(provider)?.defaultModel || '';
  // La clave guardada solo vale para el proveedor y la URL con que se escribió.
  const needsKey =
    !!stored.keyLast4 &&
    !apiKey.trim() &&
    (provider !== stored.provider ||
      (provider === 'openai_compatible' &&
        baseUrl.trim().replace(/\/+$/, '') !== (stored.baseUrl ?? '').replace(/\/+$/, '')));

  const input = parseDecimal(inPrice);
  const output = parseDecimal(outPrice);
  const priceInvalid =
    input === undefined || output === undefined || (input === null) !== (output === null);
  const savedPrice = priceOf(effectiveModel);
  const modelPrices =
    !effectiveModel || priceInvalid
      ? undefined
      : typeof input === 'number' && typeof output === 'number'
        ? [{ model: effectiveModel, inputPerMTokUsd: input, outputPerMTokUsd: output }]
        : savedPrice
          ? [{ model: effectiveModel, inputPerMTokUsd: null, outputPerMTokUsd: null }]
          : undefined;

  return {
    provider,
    setProvider(next: WhatsappAiProvider) {
      setProvider(next);
      setModel(presetOf(next)?.defaultModel ?? '');
    },
    model,
    setModel,
    effectiveModel,
    baseUrl,
    setBaseUrl,
    apiKey,
    setApiKey,
    inPrice,
    setInPrice,
    outPrice,
    setOutPrice,
    needsKey,
    priceInvalid,
    modelPrices,
    askPrice:
      provider === 'openai_compatible' ||
      data.modelsWithoutPrice.includes(effectiveModel) ||
      !!savedPrice ||
      !!inPrice ||
      !!outPrice,
    written: {
      provider,
      model: model.trim(),
      baseUrl: provider === 'openai_compatible' ? baseUrl.trim() : '',
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    },
    /** El precio escrito, para estimar el coste de una prueba. */
    testPrice:
      typeof input === 'number' && typeof output === 'number'
        ? { inputPerMTokUsd: input, outputPerMTokUsd: output }
        : {},
  };
}
export type ConnectionDraft = ReturnType<typeof useConnectionDraft>;

export function ConnectionFields({
  idPrefix,
  draft,
  keyLast4,
}: {
  idPrefix: string;
  draft: ConnectionDraft;
  keyLast4: string | null;
}) {
  const preset = presetOf(draft.provider);
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-provider`}>Proveedor</Label>
          <Select
            value={draft.provider}
            onValueChange={(v) => draft.setProvider(v as WhatsappAiProvider)}
          >
            <SelectTrigger id={`${idPrefix}-provider`}>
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
          <Label htmlFor={`${idPrefix}-model`}>Modelo</Label>
          <Input
            id={`${idPrefix}-model`}
            list={`${idPrefix}-models`}
            value={draft.model}
            onChange={(e) => draft.setModel(e.target.value)}
            placeholder={preset?.defaultModel || 'Nombre del modelo'}
            className="text-base sm:text-sm"
          />
          <datalist id={`${idPrefix}-models`}>
            {preset?.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </div>
      </div>
      {draft.provider === 'openai_compatible' && (
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-url`}>URL de la API</Label>
          <Input
            id={`${idPrefix}-url`}
            value={draft.baseUrl}
            onChange={(e) => draft.setBaseUrl(e.target.value)}
            placeholder="https://api.proveedor.com/v1"
            className="text-base sm:text-sm"
          />
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-key`}>Clave de API</Label>
        <Input
          id={`${idPrefix}-key`}
          type="password"
          autoComplete="new-password"
          value={draft.apiKey}
          onChange={(e) => draft.setApiKey(e.target.value)}
          placeholder={
            keyLast4
              ? `Guardada (termina en ${keyLast4}). Escribe otra para cambiarla.`
              : 'Pega aquí la clave'
          }
          className="text-base sm:text-sm"
        />
        {draft.needsKey && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Has cambiado de proveedor o de URL: vuelve a escribir la clave. La guardada no se envía
            a otro servidor.
          </p>
        )}
      </div>
      {draft.askPrice && (
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Precio del modelo (dólares por millón de tokens)</p>
          <div className="flex flex-wrap gap-3">
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-in`} className="text-xs">
                Entrada
              </Label>
              <Input
                id={`${idPrefix}-in`}
                inputMode="decimal"
                value={draft.inPrice}
                onChange={(e) => draft.setInPrice(e.target.value)}
                className="w-28 text-base sm:text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-out`} className="text-xs">
                Salida
              </Label>
              <Input
                id={`${idPrefix}-out`}
                inputMode="decimal"
                value={draft.outPrice}
                onChange={(e) => draft.setOutPrice(e.target.value)}
                className="w-28 text-base sm:text-sm"
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Solo se usa si no conocemos el precio del modelo. Sin él, el coste es una estimación.
          </p>
          {draft.priceInvalid && (
            <p className="text-xs text-destructive">Escribe los dos precios (o ninguno).</p>
          )}
        </div>
      )}
    </>
  );
}

const SOURCE = {
  known: '',
  custom: ' (con tu precio)',
  estimate: ' (precio estimado)',
} as const;

/** «Probar» lo escrito con el prompt de la cuenta de demostración. */
export function TestBox({
  idPrefix,
  draft,
  target,
  disabled,
  maxOutputTokens,
}: {
  idPrefix: string;
  draft: ConnectionDraft;
  target: 'primary' | 'backup';
  disabled: boolean;
  maxOutputTokens?: number | null;
}) {
  const test = useTestAdminWhatsappAi();
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<WhatsappAiTestResultDto | null>(null);

  async function run() {
    setResult(null);
    try {
      setResult(
        await test.mutateAsync({
          ...draft.written,
          ...draft.testPrice,
          target,
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(message.trim() ? { message: message.trim() } : {}),
        }),
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo probar.');
    }
  }

  const m = result?.metrics;
  return (
    <div className="space-y-2 border-t pt-4">
      <Label htmlFor={`${idPrefix}-msg`}>Probar como si escribiera un cliente</Label>
      <Textarea
        id={`${idPrefix}-msg`}
        rows={2}
        value={message}
        maxLength={1000}
        onChange={(e) => setMessage(e.target.value)}
        placeholder="¿Qué trasteros tenéis y cuánto cuestan?"
      />
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || test.isPending || draft.needsKey}
        onClick={() => void run()}
      >
        {test.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
        Probar
      </Button>
      <p className="text-xs text-muted-foreground">
        Usa lo escrito arriba, aunque no esté guardado, con el mismo prompt que usa el asistente en
        la cuenta de demostración. Cada prueba gasta una llamada.
      </p>
      {result && (
        <div className="space-y-2" aria-live="polite">
          {result.ok ? (
            <>
              <p className="max-w-md whitespace-pre-wrap rounded-2xl rounded-tl-sm bg-emerald-50 p-3 text-sm text-emerald-950 dark:bg-emerald-950 dark:text-emerald-100">
                {result.sample}
              </p>
              {result.handoff && (
                <p className="text-xs text-muted-foreground">
                  Aquí el asistente pasaría la conversación a una persona.
                </p>
              )}
            </>
          ) : (
            <p className="break-words text-sm text-destructive">{result.error}</p>
          )}
          {m && (
            <p className="text-xs text-muted-foreground">
              {(m.latencyMs / 1000).toLocaleString('es-ES', { maximumFractionDigits: 1 })} s ·{' '}
              {count(m.inputTokens)} tokens de entrada y {count(m.outputTokens)} de salida ·{' '}
              {money(m.costEur)}
              {SOURCE[m.priceSource]}
            </p>
          )}
          {result.demoName !== undefined && (
            <p className="text-xs text-muted-foreground">
              {result.demoName
                ? `Con los datos de «${result.demoName}».`
                : 'No hay cuenta de demostración: se ha usado un negocio de ejemplo.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
