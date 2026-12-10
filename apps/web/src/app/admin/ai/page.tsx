'use client';

import { parseAiLimitInput, SUGGESTED_AI_MODELS } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { UpdatePlatformAiSettingsInput } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  useAdminAiSettings,
  useAdminAiUsage,
  useTestAdminAiSettings,
  useUpdateAdminAiSettings,
} from '@/lib/admin/ai-hooks';
import { useAdminSubscriptionPlans } from '@/lib/admin/hooks';
import { useDraft } from '@/lib/admin/use-draft';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime, formatNumber } from '@/lib/format';

const SOURCE_LABEL = {
  panel: 'Clave del panel',
  env: 'Clave de las variables del servidor',
  demo: 'Simulador (solo desarrollo)',
  none: 'Sin clave: la IA no responde',
} as const;

/** El límite guardado como texto de un campo (vacío = sin tope). */
const asText = (v: number | null | undefined) =>
  v === undefined ? undefined : v === null ? '' : String(v);

/**
 * Asistente IA del panel de los tenants: clave de Anthropic y modelo (sin
 * volver a desplegar; si no hay clave aquí se usan las variables del servidor)
 * y cuántas consultas puede hacer cada tenant. Cada tarjeta guarda solo lo que
 * se ha cambiado en ella.
 */
export default function AdminAiPage() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const settings = useAdminAiSettings();
  const update = useUpdateAdminAiSettings();
  const test = useTestAdminAiSettings();
  const usage = useAdminAiUsage();
  const plans = useAdminSubscriptionPlans();
  const d = settings.data;

  const [apiKey, setApiKey] = useState('');
  const model = useDraft(d ? (d.panelModel ?? '') : undefined);
  const monthly = useDraft(asText(d?.monthlyQueryLimit));
  const daily = useDraft(asText(d?.dailyUserLimit));
  const portalDaily = useDraft(asText(d?.portalDailyLimit));
  const webModel = useDraft(d ? (d.panelWebModel ?? '') : undefined);
  const webMonthly = useDraft(asText(d?.webMonthlyLimit));
  const webDaily = useDraft(asText(d?.webVisitorDailyLimit));
  const costAlert = useDraft(asText(d?.monthlyCostAlertUsd));
  // Límites por plan, como JSON `{ slug: texto }`.
  const plansDraft = useDraft(
    d
      ? JSON.stringify(
          Object.fromEntries(Object.entries(d.planLimits).map(([k, v]) => [k, String(v)])),
        )
      : undefined,
  );
  const planLimits = JSON.parse(plansDraft.value || '{}') as Record<string, string>;
  const [prompt, setPrompt] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);

  async function send(input: UpdatePlatformAiSettingsInput, done: () => void) {
    if (Object.keys(input).length === 0) {
      toast.info('No hay cambios que guardar.');
      return;
    }
    try {
      await update.mutateAsync(input);
      done();
      toast.success('Ajustes del asistente guardados. Se aplican en menos de un minuto.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  /**
   * Lee los límites cambiados. Nunca convierte algo mal escrito en 0, y antes
   * de guardar un 0 (que bloquea) pregunta.
   */
  async function readLimits(
    fields: { label: string; text: string; max?: number }[],
  ): Promise<(number | null)[] | null> {
    const values: (number | null)[] = [];
    for (const f of fields) {
      const r = parseAiLimitInput(f.text, f.max);
      if (!r.ok) {
        toast.error(`«${f.label}»: escribe un número entero desde 0, o déjalo vacío.`);
        return null;
      }
      values.push(r.value);
    }
    const blocked = fields.filter((_, i) => values[i] === 0).map((f) => `«${f.label}»`);
    if (
      blocked.length > 0 &&
      !(await confirm({
        title: 'Un 0 bloquea la función',
        description: `Con 0 en ${blocked.join(', ')} nadie podrá usarlo. Si lo que quieres es no poner tope, deja el campo vacío.`,
        confirmLabel: 'Bloquear',
        destructive: true,
      }))
    ) {
      return null;
    }
    return values;
  }

  async function saveLimits() {
    const fields = [
      { key: 'monthlyQueryLimit' as const, draft: monthly, label: 'Consultas al mes por tenant' },
      {
        key: 'dailyUserLimit' as const,
        draft: daily,
        label: 'Consultas al día por persona',
        max: 100_000,
      },
      {
        key: 'portalDailyLimit' as const,
        draft: portalDaily,
        label: 'Preguntas al día por inquilino',
        max: 100_000,
      },
    ].filter((f) => f.draft.dirty);
    const planEntries = plansDraft.dirty
      ? Object.entries(planLimits).filter(([, v]) => v.trim() !== '')
      : [];
    const values = await readLimits([
      ...fields.map((f) => ({ label: f.label, text: f.draft.value, max: f.max })),
      ...planEntries.map(([slug, v]) => ({
        label: `Plan ${(plans.data ?? []).find((p) => p.slug === slug)?.name ?? slug}`,
        text: v,
      })),
    ]);
    if (!values) return;
    await send(
      {
        ...Object.fromEntries(fields.map((f, i) => [f.key, values[i]])),
        ...(plansDraft.dirty
          ? {
              planLimits: Object.fromEntries(
                planEntries.map(([slug], i) => [slug, values[fields.length + i] as number]),
              ),
            }
          : {}),
      },
      () => {
        for (const f of fields) f.draft.reset();
        plansDraft.reset();
      },
    );
  }

  async function saveWeb() {
    const fields = [
      { key: 'webMonthlyLimit' as const, draft: webMonthly, label: 'Respuestas al mes por tenant' },
      {
        key: 'webVisitorDailyLimit' as const,
        draft: webDaily,
        label: 'Preguntas al día por visitante',
        max: 1000,
      },
    ].filter((f) => f.draft.dirty);
    const values = await readLimits(
      fields.map((f) => ({ label: f.label, text: f.draft.value, max: f.max })),
    );
    if (!values) return;
    await send(
      {
        ...Object.fromEntries(fields.map((f, i) => [f.key, values[i]])),
        ...(webModel.dirty ? { webModel: webModel.value.trim() } : {}),
      },
      () => {
        for (const f of fields) f.draft.reset();
        webModel.reset();
      },
    );
  }

  async function saveKey() {
    await send(
      {
        ...(model.dirty ? { model: model.value.trim() } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      },
      () => {
        model.reset();
        setApiKey('');
      },
    );
  }

  async function removeKey() {
    if (
      !(await confirm({
        title: '¿Quitar la clave del panel?',
        description: d?.envKeyConfigured
          ? 'Se pasará a usar la clave de las variables del servidor.'
          : 'No hay otra clave: la IA dejará de responder a todos los tenants (los que tengan su propia clave seguirán).',
        confirmLabel: 'Quitar la clave',
        destructive: true,
      }))
    ) {
      return;
    }
    await send({ apiKey: '' }, () => setApiKey(''));
  }

  async function saveAlert() {
    const text = costAlert.value.trim().replace(',', '.');
    const value = text === '' ? null : Number(text);
    if (value !== null && (!Number.isFinite(value) || value < 0)) {
      toast.error('Escribe un importe en dólares, o déjalo vacío para no avisar.');
      return;
    }
    await send(costAlert.dirty ? { monthlyCostAlertUsd: value } : {}, costAlert.reset);
  }

  async function runTest(withPrompt = false) {
    try {
      setAnswer(null);
      // Se prueba lo escrito, aunque no esté guardado.
      const r = await test.mutateAsync({
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(model.dirty ? { model: model.value.trim() } : {}),
        ...(withPrompt ? { prompt: prompt.trim() } : {}),
      });
      if (r.ok) {
        if (r.answer) setAnswer(r.answer);
        else toast.success(`${r.message} Modelo: ${r.model}.`);
      } else toast.error(r.message);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo probar.');
    }
  }

  if (settings.isError && !d) {
    return <AdminError onRetry={() => void settings.refetch()} />;
  }
  if (!d) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  const u = usage.data;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Asistente IA</h1>
        <p className="text-sm text-muted-foreground">
          La IA del asistente del panel de los tenants (no la de WhatsApp, que va aparte). Lo que
          guardes aquí manda sobre las variables del servidor, sin volver a desplegar.
        </p>
      </div>

      {d.source === 'none' && (
        <p
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
        >
          No hay ninguna clave de IA: el asistente, el área de clientes y el chat de las webs no
          responden (salvo en los tenants con su propia clave).
        </p>
      )}
      {d.panelKeyUnreadable && (
        <p
          role="alert"
          className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          La clave guardada en el panel no se puede leer (¿ha cambiado la clave de cifrado del
          servidor?). Vuelve a escribirla.
        </p>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            Uso este mes
            {u?.overAlert && <Badge variant="destructive">Supera el aviso de gasto</Badge>}
          </CardTitle>
          <CardDescription>
            Coste estimado con el precio de cada modelo, contando lo que va a la caché de Anthropic
            a su tarifa. Lo hecho con la clave propia de un tenant no cuenta.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {u ? (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
                <Stat label="Consultas del asistente" value={formatNumber(u.queries, 0)} />
                <Stat label="Respuestas del chat web" value={formatNumber(u.webReplies, 0)} />
                <Stat label="Con claves de los tenants" value={formatNumber(u.ownKeyQueries, 0)} />
                <Stat label="Gasto estimado" value={`${formatNumber(u.costUsd)} $`} />
                <Stat
                  label="Previsión a fin de mes"
                  value={`${formatNumber(u.projectedCostUsd)} $`}
                />
              </div>
              {u.platformOwn.calls > 0 && (
                <p className="text-sm text-muted-foreground">
                  Uso de la propia plataforma (asistente de SEO, resúmenes de los comerciales y
                  pruebas): {formatNumber(u.platformOwn.calls, 0)} llamadas ·{' '}
                  {formatNumber(u.platformOwn.costUsd)} $ (incluido en el gasto).
                </p>
              )}
              {u.whatsapp.calls > 0 && (
                <p className="text-sm text-muted-foreground">
                  IA de WhatsApp, aparte: {formatNumber(u.whatsapp.calls, 0)} respuestas ·{' '}
                  {formatNumber(u.whatsapp.costUsd)} $ (no está en el gasto de arriba).
                </p>
              )}
              {u.topTenants.length > 0 && (
                <div className="text-sm">
                  <p className="mb-1 font-medium">Los que más gastan</p>
                  <ul className="space-y-0.5 text-muted-foreground">
                    {u.topTenants.map((t) => (
                      <li key={t.tenantId} className="flex justify-between gap-2">
                        <a href={`/admin/tenants/${t.tenantId}`} className="hover:underline">
                          {t.name}
                        </a>
                        <span>
                          {formatNumber(t.queries, 0)} llamadas · {formatNumber(t.costUsd)} $
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : usage.isError ? (
            <AdminError onRetry={() => void usage.refetch()} />
          ) : (
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          )}
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="ai-cost-alert">Avisarme si el gasto del mes pasa de ($)</Label>
              <Input
                id="ai-cost-alert"
                inputMode="decimal"
                value={costAlert.value}
                onChange={(e) => costAlert.set(e.target.value)}
                placeholder="Sin aviso"
                className="w-40 text-base sm:text-sm"
              />
            </div>
            <Button onClick={() => void saveAlert()} disabled={update.isPending || !canEdit}>
              Guardar
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Te avisamos al llegar al 80 %, al superarlo y si la previsión del mes lo supera, una vez
            cada uno: en el panel, el móvil, Telegram o Slack y los emails de Alertas. Vacío o 0,
            sin aviso. La IA de WhatsApp no cuenta.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            Clave y modelo
            <Badge variant={d.source === 'none' ? 'destructive' : 'outline'}>
              {SOURCE_LABEL[d.source]}
            </Badge>
          </CardTitle>
          <CardDescription>
            Ahora se usa el modelo <span className="font-mono">{d.model}</span>.{' '}
            {d.envKeyConfigured
              ? 'Las variables del servidor también tienen una clave: es la de respaldo si quitas la del panel.'
              : 'Las variables del servidor no tienen clave: sin la del panel, la IA no responde.'}
            {d.updatedAt ? ` Último cambio: ${formatDateTime(d.updatedAt)}.` : ''}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ai-key">Clave de Anthropic</Label>
              <Input
                id="ai-key"
                type="password"
                // «new-password»: que el navegador no rellene aquí la contraseña del panel.
                autoComplete="new-password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  d.panelKeyConfigured ? `Guardada (termina en ${d.panelKeyLast4})` : 'sk-ant-…'
                }
                className="text-base sm:text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Se guarda cifrada y no se vuelve a mostrar. Déjalo vacío para no cambiarla.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ai-model">Modelo</Label>
              <Input
                id="ai-model"
                list="ai-models"
                value={model.value}
                onChange={(e) => model.set(e.target.value)}
                placeholder={d.envModel ?? d.defaultModel}
                className="font-mono text-base sm:text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Vacío ={' '}
                {d.envModel
                  ? `el de las variables del servidor (${d.envModel})`
                  : `el de por defecto (${d.defaultModel})`}
                .
              </p>
            </div>
          </div>
          <datalist id="ai-models">
            {SUGGESTED_AI_MODELS.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void saveKey()} disabled={update.isPending || !canEdit}>
              {update.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
              Guardar
            </Button>
            <Button
              variant="outline"
              onClick={() => void runTest()}
              disabled={test.isPending || !canEdit}
            >
              {test.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
              Probar conexión
            </Button>
            {(d.panelKeyConfigured || d.panelKeyUnreadable) && (
              <Button
                variant="ghost"
                onClick={() => void removeKey()}
                disabled={update.isPending || !canEdit}
              >
                Quitar la clave del panel
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            La prueba usa la clave y el modelo que hayas escrito, aunque no estén guardados.
          </p>
          <div className="space-y-2 border-t pt-4">
            <Label htmlFor="ai-prompt">Probar con una pregunta</Label>
            <Textarea
              id="ai-prompt"
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              maxLength={2000}
              placeholder="¿Cómo reduzco la morosidad de mis inquilinos?"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={test.isPending || !canEdit || !prompt.trim()}
              onClick={() => void runTest(true)}
            >
              Preguntar
            </Button>
            {answer && (
              <p className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3 text-sm">
                {answer}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Sin datos de ningún tenant; la respuesta no se guarda.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Límite de consultas</CardTitle>
          <CardDescription>
            Una consulta es una pregunta al asistente (también redactar una respuesta, una campaña o
            un texto, y lo que pregunta un inquilino en su área de clientes). Las «Sugerencias de
            hoy» no cuentan. Para dar más a un tenant: el extra «IA ampliada» o un límite propio en
            su ficha. En todos los campos, vacío = sin tope y 0 = bloqueado.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <LimitInput
              id="ai-monthly"
              label="Consultas al mes por tenant"
              draft={monthly}
              help="Vacío = sin tope. 0 = nadie puede preguntar."
            />
            <LimitInput
              id="ai-daily"
              label="Consultas al día por persona"
              draft={daily}
              help="Vacío = sin tope diario. 0 = bloqueado."
            />
            <LimitInput
              id="ai-portal-daily"
              label="Preguntas al día por inquilino (área de clientes)"
              draft={portalDaily}
              help="Para que un solo inquilino no gaste las consultas del negocio. Vacío = sin tope. 0 = bloqueado."
            />
          </div>
          {(plans.data ?? []).length > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium">Consultas al mes por plan</p>
              <p className="text-xs text-muted-foreground">
                Vacío = el general. 0 = bloqueado. El límite propio de un tenant manda sobre el de
                su plan.
              </p>
              <div className="grid gap-3 sm:grid-cols-3">
                {(plans.data ?? []).map((p) => (
                  <div key={p.slug} className="space-y-1">
                    <Label htmlFor={`plan-${p.slug}`} className="text-xs">
                      {p.name}
                    </Label>
                    <Input
                      id={`plan-${p.slug}`}
                      inputMode="numeric"
                      value={planLimits[p.slug] ?? ''}
                      placeholder="El general"
                      onChange={(e) =>
                        plansDraft.set(JSON.stringify({ ...planLimits, [p.slug]: e.target.value }))
                      }
                      className="text-base sm:text-sm"
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
          <Button onClick={() => void saveLimits()} disabled={update.isPending || !canEdit}>
            Guardar
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Chat de la web de los tenants</CardTitle>
          <CardDescription>
            El chat con IA que ven los visitantes de la web pública de cada tenant con el asistente
            IA. Sus respuestas tienen un límite propio (no gastan las consultas del panel) y usan un
            modelo más barato. Al llegar al límite, el visitante ve el teléfono, WhatsApp y el email
            del negocio; si el tenant tiene su propia clave, sigue respondiendo con ella.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="ai-web-model">Modelo</Label>
              <Input
                id="ai-web-model"
                list="ai-models"
                value={webModel.value}
                onChange={(e) => webModel.set(e.target.value)}
                placeholder={d.webModel}
                className="font-mono text-base sm:text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Ahora: {d.webModel}. Vacío = el de por defecto.
              </p>
            </div>
            <LimitInput
              id="ai-web-monthly"
              label="Respuestas al mes por tenant"
              draft={webMonthly}
              help="Vacío = sin tope. 0 = el chat no responde. Se puede cambiar por tenant en su ficha."
            />
            <LimitInput
              id="ai-web-daily"
              label="Preguntas al día por visitante"
              draft={webDaily}
              help="Vacío = sin tope. 0 = nadie puede preguntar. Además hay un freno por IP."
            />
          </div>
          <Button onClick={() => void saveWeb()} disabled={update.isPending || !canEdit}>
            Guardar
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

function LimitInput({
  id,
  label,
  help,
  draft,
}: {
  id: string;
  label: string;
  help: string;
  draft: { value: string; set: (v: string) => void };
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        inputMode="numeric"
        value={draft.value}
        placeholder="Sin tope"
        onChange={(e) => draft.set(e.target.value)}
        className="text-base sm:text-sm"
      />
      <p className="text-xs text-muted-foreground">{help}</p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold">{value}</p>
    </div>
  );
}
