'use client';

import {
  SUCCESS_STORY_BLOCK_LABELS,
  hasComputedSuccessStoryMetric,
  successStoryDataLabel,
  type ApplySuccessStoryMetricsInput,
  type SuccessStoryBlockKey,
  type SuccessStoryComputedKey,
  type SuccessStoryDto,
} from '@storageos/shared';
import { Calculator, Link2, Loader2, RefreshCw, Search, Unlink } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminSearch } from '@/lib/admin/hooks';
import {
  useApplySuccessStoryMetrics,
  useCalculateSuccessStoryMetrics,
  useLinkSuccessStoryTenant,
  useRecalculateSuccessStoryMetrics,
} from '@/lib/admin/success-stories-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const SELECT_CLASS =
  'flex h-9 w-full rounded-md border border-input bg-background px-2 py-1 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const errorMessage = (err: unknown, fallback: string) =>
  err instanceof ApiError ? err.body.message : fallback;

/** Valor del desplegable «Dónde publicarla». */
type Choice = '' | 'highlight:new' | `highlight:${number}` | `block:${string}`;

function targetOf(
  choice: Choice,
): ApplySuccessStoryMetricsInput['placements'][number]['target'] | null {
  if (!choice) return null;
  if (choice === 'highlight:new') return { kind: 'highlight', index: null };
  const [kind, rest] = choice.split(':') as [string, string];
  if (kind === 'highlight') return { kind: 'highlight', index: Number(rest) };
  return { kind: 'block', blockKey: rest as SuccessStoryBlockKey };
}

/**
 * Cifras calculadas con los datos reales del centro vinculado al caso. Calcular
 * no publica nada: el dueño elige cuáles y dónde. Las publicadas quedan fijadas
 * con la fecha de sus datos y solo cambian con «Recalcular».
 */
export function ComputedMetricsCard({
  story,
  canEdit,
  dirty,
  onStory,
}: {
  story: SuccessStoryDto;
  canEdit: boolean;
  dirty: boolean;
  onStory: (next: SuccessStoryDto) => void;
}) {
  const confirm = useConfirm();
  const link = useLinkSuccessStoryTenant(story.id);
  const calculate = useCalculateSuccessStoryMetrics(story.id);
  const apply = useApplySuccessStoryMetrics(story.id);
  const recalculate = useRecalculateSuccessStoryMetrics(story.id);
  const [search, setSearch] = useState('');
  const found = useAdminSearch(search);
  const [choices, setChoices] = useState<Partial<Record<SuccessStoryComputedKey, Choice>>>({});

  const snapshot = story.computedMetrics;
  const staleSnapshot = Boolean(snapshot && snapshot.tenantId !== story.tenantId);
  const placed = useMemo(() => {
    const keys = new Set<SuccessStoryComputedKey>();
    for (const h of story.highlights) if (h.source) keys.add(h.source);
    for (const b of story.blocks) if (b.metric?.source) keys.add(b.metric.source);
    return keys;
  }, [story.highlights, story.blocks]);
  const anyPlaced = hasComputedSuccessStoryMetric({
    highlights: story.highlights,
    blocks: story.blocks.map((b) => ({ ...b, enabled: true })),
  });
  const busy = link.isPending || calculate.isPending || apply.isPending || recalculate.isPending;
  const locked = !canEdit || dirty || busy;
  const lockedTitle = dirty ? 'Guarda antes los cambios del caso' : undefined;

  async function onLink(tenantId: string | null) {
    if (
      tenantId === null &&
      !(await confirm({
        title: '¿Desvincular el centro?',
        description:
          'Se descarta el último cálculo. Las cifras ya publicadas se quedan como están (con su fecha).',
        confirmLabel: 'Desvincular',
      }))
    ) {
      return;
    }
    try {
      onStory(await link.mutateAsync(tenantId));
      setSearch('');
      setChoices({});
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudo vincular el centro.'));
    }
  }

  async function onCalculate() {
    try {
      onStory(await calculate.mutateAsync());
      toast.success('Cifras calculadas. Elige cuáles publicar y dónde.');
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudieron calcular las cifras.'));
    }
  }

  async function onApply() {
    const placements = Object.entries(choices).flatMap(([key, choice]) => {
      const target = targetOf(choice ?? '');
      return target ? [{ key: key as SuccessStoryComputedKey, target }] : [];
    });
    if (placements.length === 0) {
      toast.error('Elige dónde publicar al menos una cifra.');
      return;
    }
    try {
      onStory(await apply.mutateAsync(placements));
      setChoices({});
      toast.success(
        placements.length === 1 ? 'Cifra publicada en el caso.' : 'Cifras publicadas en el caso.',
      );
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudieron publicar las cifras.'));
    }
  }

  async function onRecalculate() {
    if (
      !(await confirm({
        title: '¿Recalcular las cifras publicadas?',
        description:
          'Las cifras calculadas del caso toman los datos de hoy (las escritas a mano no cambian). Si el caso está publicado, se ve enseguida.',
        confirmLabel: 'Recalcular',
      }))
    ) {
      return;
    }
    try {
      const next = await recalculate.mutateAsync();
      onStory(next);
      toast.success(
        next.updated === 0
          ? 'Recalculadas: no ha cambiado ninguna cifra.'
          : `Recalculadas: ${next.updated === 1 ? 'ha cambiado 1 cifra' : `han cambiado ${next.updated} cifras`}.`,
      );
    } catch (err) {
      toast.error(errorMessage(err, 'No se pudieron recalcular las cifras.'));
    }
  }

  const options: { value: Choice; label: string }[] = [
    { value: '', label: 'No publicar' },
    ...story.highlights.map((h, i) => ({
      value: `highlight:${i}` as Choice,
      label: `Cifra destacada ${i + 1}: ${h.value} ${h.label}`.slice(0, 70),
    })),
    ...(story.highlights.length < 4
      ? [{ value: 'highlight:new' as Choice, label: 'Cifra destacada nueva' }]
      : []),
    ...story.blocks.map((b) => ({
      value: `block:${b.key}` as Choice,
      label: `Bloque «${b.title || SUCCESS_STORY_BLOCK_LABELS[b.key]}»${b.enabled ? '' : ' (apagado)'}`,
    })),
  ];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">Cifras con los datos del centro</CardTitle>
        <CardDescription>
          Solo agregados del centro (porcentajes y recuentos), nunca datos de un inquilino. Calcular
          no publica nada: eliges cuáles y dónde. Las publicadas quedan fijadas con la fecha de sus
          datos y solo cambian con «Recalcular».
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="story-tenant-search">Centro del que salen las cifras</Label>
          {story.tenantId ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Link2 className="size-4 text-muted-foreground" aria-hidden />
              <span className="font-medium">{story.tenantName ?? 'Centro borrado'}</span>
              {canEdit && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onLink(null)}>
                  <Unlink className="mr-1 size-4" />
                  Desvincular
                </Button>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Sin centro vinculado: las cifras se escriben a mano.
            </p>
          )}
          {canEdit && (
            <div className="space-y-2">
              <div className="relative">
                <Search
                  className="absolute left-2.5 top-2.5 size-4 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  id="story-tenant-search"
                  className="pl-8"
                  placeholder={story.tenantId ? 'Cambiar de centro…' : 'Buscar el centro (tenant)…'}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              {search.trim().length >= 2 && (
                <ul className="divide-y rounded-md border text-sm">
                  {found.isLoading && (
                    <li className="px-3 py-2 text-muted-foreground">Buscando…</li>
                  )}
                  {found.data?.tenants.length === 0 && (
                    <li className="px-3 py-2 text-muted-foreground">
                      Ningún centro con ese nombre.
                    </li>
                  )}
                  {found.data?.tenants.slice(0, 6).map((t) => (
                    <li key={t.id} className="flex items-center justify-between gap-2 px-3 py-2">
                      <span className="min-w-0 truncate">
                        {t.name} <span className="text-muted-foreground">/{t.slug}</span>
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || t.id === story.tenantId}
                        onClick={() => void onLink(t.id)}
                      >
                        Vincular
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Button
              size="sm"
              disabled={locked || !story.tenantId}
              title={!story.tenantId ? 'Vincula antes un centro' : lockedTitle}
              onClick={() => void onCalculate()}
            >
              {calculate.isPending ? (
                <Loader2 className="mr-1 size-4 animate-spin" />
              ) : (
                <Calculator className="mr-1 size-4" />
              )}
              Calcular con los datos del centro
            </Button>
          )}
          {canEdit && anyPlaced && (
            <Button
              size="sm"
              variant="outline"
              disabled={locked || !story.tenantId}
              title={!story.tenantId ? 'Vincula antes un centro' : lockedTitle}
              onClick={() => void onRecalculate()}
            >
              {recalculate.isPending ? (
                <Loader2 className="mr-1 size-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 size-4" />
              )}
              Recalcular las publicadas
            </Button>
          )}
        </div>

        {anyPlaced && story.metricsAsOf && (
          <p className="text-sm text-muted-foreground">
            Las cifras calculadas del caso son con {successStoryDataLabel(story.metricsAsOf)}, y así
            se dice en la página.
          </p>
        )}

        {snapshot && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Calculado el {formatDateTime(snapshot.calculatedAt)}
              {staleSnapshot && ' con otro centro: vuelve a calcular antes de publicar'}.
            </p>
            <ul className="divide-y rounded-lg border">
              {snapshot.metrics.map((m) => {
                const id = `metric-target-${m.key}`;
                return (
                  <li
                    key={m.key}
                    className="grid gap-3 p-3 sm:grid-cols-[1fr_240px] sm:items-start"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-lg font-semibold tabular-nums">
                          {m.display ?? 'Sin datos'}
                        </span>
                        <span className="font-medium">{m.title}</span>
                        {placed.has(m.key) && <Badge variant="secondary">Publicada</Badge>}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {m.definition}
                        {m.base ? ` Sobre ${m.base}.` : ''}
                      </p>
                    </div>
                    {canEdit && (
                      <div className="space-y-1">
                        <Label htmlFor={id} className="text-xs">
                          Dónde publicarla
                        </Label>
                        <select
                          id={id}
                          className={SELECT_CLASS}
                          disabled={locked || m.display === null || staleSnapshot}
                          value={choices[m.key] ?? ''}
                          onChange={(e) =>
                            setChoices((c) => ({ ...c, [m.key]: e.target.value as Choice }))
                          }
                        >
                          {options.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  size="sm"
                  disabled={locked || staleSnapshot || !Object.values(choices).some(Boolean)}
                  title={lockedTitle}
                  onClick={() => void onApply()}
                >
                  {apply.isPending && <Loader2 className="mr-1 size-4 animate-spin" />}
                  Publicar las elegidas
                </Button>
                <p className="text-xs text-muted-foreground">
                  En una cifra con un hueco <code className="rounded bg-muted px-1">[cifra]</code>{' '}
                  se conserva lo que mide; si no, pasa a decir lo que mide la calculada.
                </p>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
