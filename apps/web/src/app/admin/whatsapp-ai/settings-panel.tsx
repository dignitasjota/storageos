'use client';

import {
  parseAiLimitInput,
  type PlatformWhatsappAiDto,
  type UpdatePlatformWhatsappAiInput,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { ConnectionFields, TestBox, useConnectionDraft } from './connection-fields';
import { parseDecimal } from './shared';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useUpdateAdminWhatsappAi } from '@/lib/admin/whatsapp-ai-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

/** Proveedor principal, respaldo y opciones de la IA de la plataforma. */
export function SettingsPanel({
  data,
  canEdit,
}: {
  data: PlatformWhatsappAiDto;
  canEdit: boolean;
}) {
  return (
    <div className="space-y-4">
      <PrimaryCard data={data} canEdit={canEdit} />
      <BackupCard data={data} canEdit={canEdit} />
      <OptionsCard data={data} canEdit={canEdit} />
    </div>
  );
}

function useSave() {
  const update = useUpdateAdminWhatsappAi();
  async function save(input: UpdatePlatformWhatsappAiInput, done: string) {
    try {
      const saved = await update.mutateAsync(input);
      toast.success(done);
      return saved;
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
      return null;
    }
  }
  return { save, saving: update.isPending };
}

function PrimaryCard({ data, canEdit }: { data: PlatformWhatsappAiDto; canEdit: boolean }) {
  const ask = useConfirm();
  const { save, saving } = useSave();
  const draft = useConnectionDraft(data, data);
  const [enabled, setEnabled] = useState(data.enabled);
  const [limit, setLimit] = useState(
    data.monthlyReplyLimit === null ? '' : String(data.monthlyReplyLimit),
  );
  const parsedLimit = parseAiLimitInput(limit, 100_000);

  async function submit() {
    if (!parsedLimit.ok) return;
    if (parsedLimit.value === 0 && data.monthlyReplyLimit !== 0) {
      const ok = await ask({
        title: '¿Bloquear la IA de TrasterOS para todos?',
        description:
          'Con 0 respuestas al mes, ningún tenant podrá usar la IA de la plataforma (salvo los que tengan un límite propio en su ficha). Para no poner tope, deja el campo vacío.',
        confirmLabel: 'Guardar con 0',
        destructive: true,
      });
      if (!ok) return;
    }
    const saved = await save(
      {
        ...draft.written,
        enabled,
        monthlyReplyLimit: parsedLimit.value,
        ...(draft.modelPrices ? { modelPrices: draft.modelPrices } : {}),
      },
      'IA de WhatsApp guardada.',
    );
    if (saved) draft.setApiKey('');
  }

  async function removeKey() {
    const ok = await ask({
      title: '¿Quitar la clave de API?',
      description:
        'La IA de la plataforma se apaga (también el respaldo) y los asistentes sin clave propia dejan de responder.',
      confirmLabel: 'Quitar la clave',
      destructive: true,
    });
    if (!ok) return;
    if (await save({ removeKey: true }, 'Clave quitada. La IA de la plataforma queda apagada.')) {
      draft.setApiKey('');
      setEnabled(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Proveedor y clave</CardTitle>
        <CardDescription>
          Los mensajes de los clientes (nombre, teléfono y lo que escriben) se envían al proveedor.
          Si está fuera de la UE, recógelo en la política de privacidad y en el contrato de encargo
          con los tenants.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ConnectionFields idPrefix="wa-ai" draft={draft} keyLast4={data.keyLast4} />
        {data.keyLast4 && canEdit && (
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            onClick={() => void removeKey()}
            disabled={saving}
          >
            Quitar la clave
          </Button>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="wa-ai-limit">Respuestas al mes por tenant</Label>
          <Input
            id="wa-ai-limit"
            inputMode="numeric"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            placeholder="Sin tope"
            aria-invalid={!parsedLimit.ok}
            className="w-40 text-base sm:text-sm"
          />
          <p className="text-xs text-muted-foreground">
            Se puede cambiar por tenant en la pestaña «Negocios». Vacío = sin tope; 0 = bloqueado
            (solo responden quienes tengan su propia clave).
          </p>
          {!parsedLimit.ok && (
            <p className="text-xs text-destructive">Escribe un número entero entre 0 y 100000.</p>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
          Activar la IA de WhatsApp de la plataforma
        </label>
        <Button
          onClick={() => void submit()}
          disabled={saving || !canEdit || draft.needsKey || draft.priceInvalid || !parsedLimit.ok}
        >
          {saving && <Loader2 className="mr-2 size-4 animate-spin" />}
          Guardar
        </Button>
        <TestBox idPrefix="wa-ai" draft={draft} target="primary" disabled={!canEdit} />
      </CardContent>
    </Card>
  );
}

function BackupCard({ data, canEdit }: { data: PlatformWhatsappAiDto; canEdit: boolean }) {
  const ask = useConfirm();
  const { save, saving } = useSave();
  const { backup } = data;
  const draft = useConnectionDraft(data, backup);
  const [enabled, setEnabled] = useState(backup.enabled);

  async function submit() {
    const saved = await save(
      {
        backup: { ...draft.written, enabled },
        ...(draft.modelPrices ? { modelPrices: draft.modelPrices } : {}),
      },
      'Respaldo guardado.',
    );
    if (saved) draft.setApiKey('');
  }

  async function removeKey() {
    const ok = await ask({
      title: '¿Quitar la clave del respaldo?',
      description: 'Si falla el proveedor principal, las conversaciones pasarán a cada negocio.',
      confirmLabel: 'Quitar la clave',
      destructive: true,
    });
    if (!ok) return;
    if (await save({ backup: { removeKey: true } }, 'Clave del respaldo quitada.')) {
      draft.setApiKey('');
      setEnabled(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Proveedor de respaldo</CardTitle>
        <CardDescription>
          Si el principal falla, el asistente responde con este sin que nadie tenga que hacer nada.
          Si fallan los dos, la conversación pasa a una persona. Conviene que sea de otra empresa.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {backup.health.failingSince && (
          <p role="alert" className="break-words text-sm text-destructive">
            El respaldo está fallando desde el {formatDateTime(backup.health.failingSince)}.{' '}
            {backup.health.lastError}
          </p>
        )}
        {backup.health.lastOkAt && (
          <p className="text-xs text-muted-foreground">
            Última respuesta correcta del respaldo: {formatDateTime(backup.health.lastOkAt)}.
          </p>
        )}
        <ConnectionFields idPrefix="wa-backup" draft={draft} keyLast4={backup.keyLast4} />
        {backup.keyLast4 && canEdit && (
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            onClick={() => void removeKey()}
            disabled={saving}
          >
            Quitar la clave
          </Button>
        )}
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
          Usar el respaldo cuando falle el principal
        </label>
        <Button
          onClick={() => void submit()}
          disabled={saving || !canEdit || draft.needsKey || draft.priceInvalid}
        >
          {saving && <Loader2 className="mr-2 size-4 animate-spin" />}
          Guardar respaldo
        </Button>
        <TestBox idPrefix="wa-backup" draft={draft} target="backup" disabled={!canEdit} />
      </CardContent>
    </Card>
  );
}

function OptionsCard({ data, canEdit }: { data: PlatformWhatsappAiDto; canEdit: boolean }) {
  const { save, saving } = useSave();
  const [alerts, setAlerts] = useState(data.limitAlertsEnabled);
  const [tokens, setTokens] = useState(
    data.maxOutputTokens === null ? '' : String(data.maxOutputTokens),
  );
  const [rate, setRate] = useState(String(data.usdEurRate).replace('.', ','));
  const parsedTokens = parseDecimal(tokens);
  const tokensValid =
    parsedTokens === null ||
    (parsedTokens !== undefined &&
      Number.isInteger(parsedTokens) &&
      parsedTokens >= 200 &&
      parsedTokens <= 8000);
  const parsedRate = parseDecimal(rate);
  const rateValid = typeof parsedRate === 'number' && parsedRate >= 0.5 && parsedRate <= 1.5;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Avisos y opciones</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            className="mt-0.5"
            checked={alerts}
            onCheckedChange={(v) => setAlerts(v === true)}
          />
          <span>
            Avisarme cuando un negocio llegue al 80 % o al 100 % de sus respuestas
            <span className="block text-xs text-muted-foreground">
              En la campana y el móvil, una vez al mes por negocio. Al negocio se le avisa siempre.
            </span>
          </span>
        </label>
        <div className="space-y-1.5">
          <Label htmlFor="wa-ai-tokens">Tokens máximos por respuesta</Label>
          <Input
            id="wa-ai-tokens"
            inputMode="numeric"
            value={tokens}
            onChange={(e) => setTokens(e.target.value)}
            placeholder="Automático"
            aria-invalid={!tokensValid}
            className="w-40 text-base sm:text-sm"
          />
          <p className="text-xs text-muted-foreground">
            Vacío = automático (700, o 2000 en modelos que razonan). Súbelo si las respuestas se
            quedan a medias. Entre 200 y 8000.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wa-ai-rate">Euros por cada dólar</Label>
          <Input
            id="wa-ai-rate"
            inputMode="decimal"
            value={rate}
            onChange={(e) => setRate(e.target.value)}
            aria-invalid={!rateValid}
            className="w-40 text-base sm:text-sm"
          />
          <p className="text-xs text-muted-foreground">
            Para comparar el coste (en dólares) con lo que cobras (en euros).
          </p>
        </div>
        <Button
          disabled={saving || !canEdit || !tokensValid || !rateValid}
          onClick={() =>
            void save(
              {
                limitAlertsEnabled: alerts,
                maxOutputTokens: parsedTokens ?? null,
                usdEurRate: parsedRate ?? undefined,
              },
              'Opciones guardadas.',
            )
          }
        >
          Guardar opciones
        </Button>
      </CardContent>
    </Card>
  );
}
