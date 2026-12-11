'use client';

import {
  parseAiLimitInput,
  type PlatformWhatsappAiDto,
  type UpdatePlatformWhatsappAiInput,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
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
import { useAdminSubscriptionPlans } from '@/lib/admin/hooks';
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
      <PlanLimitsCard data={data} canEdit={canEdit} />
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
            Se puede cambiar por plan (más abajo) y por tenant en la pestaña «Negocios». Vacío = sin
            tope; 0 = bloqueado (solo responden quienes tengan su propia clave o hayan comprado un
            paquete de respuestas).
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

/** Respuestas al mes por plan (como las consultas por plan del Asistente IA). */
function PlanLimitsCard({ data, canEdit }: { data: PlatformWhatsappAiDto; canEdit: boolean }) {
  const ask = useConfirm();
  const { save, saving } = useSave();
  const plans = useAdminSubscriptionPlans();
  const saved = Object.fromEntries(Object.entries(data.planLimits).map(([k, v]) => [k, String(v)]));
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const values = draft ?? saved;
  const rows = plans.data ?? [];
  const parsed = rows.map((p) => ({
    plan: p,
    result: parseAiLimitInput(values[p.slug] ?? '', 100_000),
  }));
  const invalid = parsed.some((r) => !r.result.ok);

  async function submit() {
    if (invalid) return;
    const planLimits: Record<string, number> = {};
    const blocked: string[] = [];
    for (const { plan, result } of parsed) {
      if (!result.ok || result.value === null) continue;
      planLimits[plan.slug] = result.value;
      if (result.value === 0 && data.planLimits[plan.slug] !== 0) blocked.push(plan.name);
    }
    if (blocked.length > 0) {
      const ok = await ask({
        title: `¿Bloquear la IA de TrasterOS en ${blocked.join(', ')}?`,
        description:
          'Con 0 respuestas al mes, los negocios de ese plan solo responderán con su propia clave o con lo que compren en paquetes de respuestas. Para usar el límite general, deja el campo vacío.',
        confirmLabel: 'Guardar con 0',
        destructive: true,
      });
      if (!ok) return;
    }
    if (await save({ planLimits }, 'Límites por plan guardados.')) setDraft(null);
  }

  if (rows.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Respuestas al mes por plan</CardTitle>
        <CardDescription>
          Vacío = el general. 0 = bloqueado. El límite propio de un negocio manda sobre el de su
          plan, y los paquetes de respuestas que contrate se suman a cualquiera de ellos.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          {parsed.map(({ plan, result }) => (
            <div key={plan.slug} className="space-y-1">
              <Label htmlFor={`wa-plan-${plan.slug}`} className="text-xs">
                {plan.name}
              </Label>
              <Input
                id={`wa-plan-${plan.slug}`}
                inputMode="numeric"
                value={values[plan.slug] ?? ''}
                placeholder="El general"
                aria-invalid={!result.ok}
                onChange={(e) => setDraft({ ...values, [plan.slug]: e.target.value })}
                className="text-base sm:text-sm"
              />
            </div>
          ))}
        </div>
        {invalid && (
          <p className="text-xs text-destructive">Escribe números enteros entre 0 y 100000.</p>
        )}
        <Button
          onClick={() => void submit()}
          disabled={saving || !canEdit || invalid || draft === null}
        >
          Guardar límites por plan
        </Button>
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
  const parsedTokens = parseDecimal(tokens);
  const tokensValid =
    parsedTokens === null ||
    (parsedTokens !== undefined &&
      Number.isInteger(parsedTokens) &&
      parsedTokens >= 200 &&
      parsedTokens <= 8000);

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
        <p className="text-xs text-muted-foreground">
          El coste se pasa a euros con 1 $ = {data.usdEurRate.toLocaleString('es-ES')} €, el mismo
          cambio que usa{' '}
          <Link href="/admin/finance" className="text-primary hover:underline">
            Finanzas
          </Link>
          .
        </p>
        <Button
          disabled={saving || !canEdit || !tokensValid}
          onClick={() =>
            void save(
              {
                limitAlertsEnabled: alerts,
                maxOutputTokens: parsedTokens ?? null,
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
