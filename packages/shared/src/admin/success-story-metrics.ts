import { z } from 'zod';

import {
  SUCCESS_STORY_BLOCK_LABELS,
  SUCCESS_STORY_MAX_HIGHLIGHTS,
  SuccessStoryBlockKeyEnum,
  SuccessStoryComputedKeyEnum,
  hasSuccessStoryPlaceholder,
  type SuccessStoryBlockKey,
  type SuccessStoryComputedKey,
  type SuccessStoryMetricInput,
} from './success-stories';

/**
 * Cifras de un caso de éxito calculadas con los datos reales del centro (el
 * tenant vinculado al caso). Solo agregados, nunca datos de un inquilino. El
 * cálculo es una propuesta: el dueño elige cuáles publicar y dónde; las
 * publicadas quedan fijadas con su fecha y solo cambian con «Recalcular».
 *
 * Cada cifra sale de una definición que ya existe en la aplicación (Analítica,
 * Resumen, cobros), y lleva su explicación en una línea.
 */

export interface SuccessStoryComputedInfo {
  /** Nombre en el panel. */
  title: string;
  /** Lo que mide, como etiqueta de la cifra publicada («de ocupación»). */
  label: string;
  /** Cómo se calcula, en una línea. */
  definition: string;
  unit: 'pct' | 'count';
}

export const SUCCESS_STORY_COMPUTED_INFO: Record<
  SuccessStoryComputedKey,
  SuccessStoryComputedInfo
> = {
  occupancy_now: {
    title: 'Ocupación hoy',
    label: 'de ocupación',
    definition:
      'Trasteros ocupados sobre el total de trasteros de los locales abiertos, hoy (como Analítica → Ocupación).',
    unit: 'pct',
  },
  occupancy_year_ago: {
    title: 'Ocupación hace 12 meses',
    label: 'de ocupación hace un año',
    definition:
      'Trasteros alquilados sobre los que existían al cerrar el mismo mes del año pasado (Analítica → Ocupación mes a mes).',
    unit: 'pct',
  },
  units: {
    title: 'Trasteros',
    label: 'trasteros',
    definition: 'Trasteros de los locales abiertos, hoy.',
    unit: 'count',
  },
  facilities: {
    title: 'Locales',
    label: 'locales',
    definition: 'Locales abiertos, hoy (sin los que están por abrir).',
    unit: 'count',
  },
  online_bookings_pct: {
    title: 'Altas por la reserva online',
    label: 'de las altas, por la reserva online',
    definition:
      'Altas de los últimos 12 meses (contratos que empezaron, como Analítica → Bajas) que salieron de una reserva online.',
    unit: 'pct',
  },
  auto_access_pct: {
    title: 'Altas con acceso automático',
    label: 'de las altas, con el acceso emitido solo',
    definition:
      'Altas de los últimos 12 meses cuyo inquilino recibió su código de acceso solo, al firmar o al pagar, sin que nadie se lo diera.',
    unit: 'pct',
  },
  auto_invoices_month: {
    title: 'Facturas al mes sin intervención',
    label: 'facturas al mes emitidas sin intervención',
    definition:
      'Media al mes de las facturas emitidas en los últimos 12 meses sin que nadie del equipo las emitiera (facturación recurrente y primera factura al pagar).',
    unit: 'count',
  },
  on_time_pct: {
    title: 'Facturas cobradas en plazo',
    label: 'de las facturas, cobradas en plazo',
    definition:
      'Facturas que vencieron en los últimos 12 meses y se cobraron como tarde el día de su vencimiento.',
    unit: 'pct',
  },
  auto_collection_pct: {
    title: 'Cobro automático',
    label: 'de lo cobrado, por cobro automático',
    definition:
      'Parte de lo cobrado en los últimos 12 meses (como «Cobrado» en el Resumen) que entró por una pasarela de pago o por domiciliación SEPA, sin registrar el cobro a mano.',
    unit: 'pct',
  },
};

/** Una cifra calculada tal como se guarda: el número y la base sobre la que sale. */
export const SuccessStoryComputedValueSchema = z.object({
  key: SuccessStoryComputedKeyEnum,
  /** Porcentaje (0-100) o recuento; null si no hay base (sin altas, sin facturas…). */
  value: z.number().nullable(),
  /** Sobre cuántos sale («34 altas», «412 facturas»); null si no aplica. */
  base: z.string().max(80).nullable().default(null),
});
export type SuccessStoryComputedValue = z.infer<typeof SuccessStoryComputedValueSchema>;

export const SuccessStoryComputedSnapshotSchema = z.object({
  tenantId: z.string().uuid(),
  calculatedAt: z.string(),
  values: z.array(SuccessStoryComputedValueSchema),
});
export type SuccessStoryComputedSnapshot = z.infer<typeof SuccessStoryComputedSnapshotSchema>;

export interface SuccessStoryComputedMetricDto extends SuccessStoryComputedInfo {
  key: SuccessStoryComputedKey;
  value: number | null;
  /** Cómo se publicaría («87 %»); null si no hay dato. */
  display: string | null;
  base: string | null;
}

/** El último cálculo de un caso (en el panel). */
export interface SuccessStoryComputedSnapshotDto {
  tenantId: string;
  calculatedAt: string;
  metrics: SuccessStoryComputedMetricDto[];
}

/** Lee un cálculo guardado; lo que no se entiende se descarta. */
export function parseSuccessStorySnapshot(raw: unknown): SuccessStoryComputedSnapshot | null {
  const parsed = SuccessStoryComputedSnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** «87 %», «1.240», «45»: como se publica una cifra calculada. */
export function formatSuccessStoryComputed(
  key: SuccessStoryComputedKey,
  value: number | null,
): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const n = Math.round(value);
  // Punto de millar siempre («1.240»; el formato de es-ES no lo pone con 4 cifras).
  const text = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const signed = n < 0 ? `-${text}` : text;
  return SUCCESS_STORY_COMPUTED_INFO[key].unit === 'pct' ? `${signed} %` : signed;
}

export function successStorySnapshotDto(
  snap: SuccessStoryComputedSnapshot,
): SuccessStoryComputedSnapshotDto {
  return {
    tenantId: snap.tenantId,
    calculatedAt: snap.calculatedAt,
    metrics: snap.values.map((v) => ({
      key: v.key,
      ...SUCCESS_STORY_COMPUTED_INFO[v.key],
      value: v.value,
      display: formatSuccessStoryComputed(v.key, v.value),
      base: v.base,
    })),
  };
}

const MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

/** «datos de diciembre de 2026» a partir del día de los datos (AAAA-MM-DD). */
export function successStoryDataLabel(asOf: string | null): string | null {
  const m = /^(\d{4})-(\d{2})/.exec(asOf ?? '');
  if (!m) return null;
  const month = MONTHS[Number(m[2]) - 1];
  return month ? `datos de ${month} de ${m[1]}` : null;
}

// ── Dónde se publica una cifra ────────────────────────────────────────────

/** Cifra destacada (una que ya hay, por su posición, o una nueva) o cifra de un bloque. */
export const SuccessStoryPlacementTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('highlight'),
    /** Posición de la cifra destacada que se sustituye; null = una nueva. */
    index: z
      .number()
      .int()
      .min(0)
      .max(SUCCESS_STORY_MAX_HIGHLIGHTS - 1)
      .nullable(),
  }),
  z.object({ kind: z.literal('block'), blockKey: SuccessStoryBlockKeyEnum }),
]);
export type SuccessStoryPlacementTarget = z.infer<typeof SuccessStoryPlacementTargetSchema>;

export const ApplySuccessStoryMetricsSchema = z.object({
  placements: z
    .array(
      z.object({ key: SuccessStoryComputedKeyEnum, target: SuccessStoryPlacementTargetSchema }),
    )
    .min(1)
    .max(12),
});
export type ApplySuccessStoryMetricsInput = z.infer<typeof ApplySuccessStoryMetricsSchema>;

export const LinkSuccessStoryTenantSchema = z.object({
  tenantId: z.string().uuid().nullable(),
});
export type LinkSuccessStoryTenantInput = z.infer<typeof LinkSuccessStoryTenantSchema>;

interface PlaceableBlock {
  key: SuccessStoryBlockKey;
  metric: SuccessStoryMetricInput | null;
}

export interface PlacedMetrics<B extends PlaceableBlock> {
  highlights: SuccessStoryMetricInput[];
  blocks: B[];
}

export class SuccessStoryPlacementError extends Error {
  constructor(
    readonly code:
      | 'no_value'
      | 'too_many_highlights'
      | 'no_such_highlight'
      | 'no_such_block'
      | 'duplicate_target',
    message: string,
  ) {
    super(message);
  }
}

/**
 * La cifra que queda en un hueco: con el valor calculado. Si lo que había era un
 * hueco `[cifra]`, se conserva el texto que lo explica (lo escribió el dueño);
 * si era otra cifra, pasa a decir lo que mide la calculada.
 */
function filled(
  previous: SuccessStoryMetricInput | null | undefined,
  key: SuccessStoryComputedKey,
  display: string,
): SuccessStoryMetricInput {
  const keepLabel =
    previous && hasSuccessStoryPlaceholder(previous.value) && previous.label.trim().length > 0;
  return {
    value: display,
    label: keepLabel ? previous.label : SUCCESS_STORY_COMPUTED_INFO[key].label,
    source: key,
  };
}

/**
 * Publica las cifras elegidas del último cálculo: en una cifra destacada (que
 * sustituye a la de esa posición o se añade) o como cifra de un bloque (que
 * rellena su hueco). Lanza `SuccessStoryPlacementError` si algo no cuadra.
 */
export function placeSuccessStoryMetrics<B extends PlaceableBlock>(
  current: PlacedMetrics<B>,
  placements: ApplySuccessStoryMetricsInput['placements'],
  values: ReadonlyMap<SuccessStoryComputedKey, number | null>,
): PlacedMetrics<B> {
  const highlights = [...current.highlights];
  const blocks = current.blocks.map((b) => ({ ...b }));
  const used = new Set<string>();
  const appended: SuccessStoryMetricInput[] = [];
  for (const p of placements) {
    const display = formatSuccessStoryComputed(p.key, values.get(p.key) ?? null);
    if (display === null) {
      throw new SuccessStoryPlacementError(
        'no_value',
        `«${SUCCESS_STORY_COMPUTED_INFO[p.key].title}» no tiene dato con la información del centro.`,
      );
    }
    const targetId =
      p.target.kind === 'block'
        ? `block:${p.target.blockKey}`
        : p.target.index === null
          ? null
          : `highlight:${p.target.index}`;
    if (targetId) {
      if (used.has(targetId)) {
        throw new SuccessStoryPlacementError(
          'duplicate_target',
          'Has elegido el mismo sitio para dos cifras.',
        );
      }
      used.add(targetId);
    }
    if (p.target.kind === 'block') {
      const key = p.target.blockKey;
      const i = blocks.findIndex((b) => b.key === key);
      if (i < 0) {
        throw new SuccessStoryPlacementError(
          'no_such_block',
          `El caso no tiene el bloque «${SUCCESS_STORY_BLOCK_LABELS[key]}».`,
        );
      }
      blocks[i] = { ...blocks[i]!, metric: filled(blocks[i]!.metric, p.key, display) };
    } else if (p.target.index === null) {
      appended.push(filled(null, p.key, display));
    } else {
      const prev = highlights[p.target.index];
      if (!prev) {
        throw new SuccessStoryPlacementError(
          'no_such_highlight',
          'Esa cifra destacada ya no existe: vuelve a cargar el caso.',
        );
      }
      highlights[p.target.index] = filled(prev, p.key, display);
    }
  }
  const next = [...highlights, ...appended];
  if (next.length > SUCCESS_STORY_MAX_HIGHLIGHTS) {
    throw new SuccessStoryPlacementError(
      'too_many_highlights',
      `Caben ${SUCCESS_STORY_MAX_HIGHLIGHTS} cifras destacadas: sustituye una en vez de añadir.`,
    );
  }
  return { highlights: next, blocks };
}

/**
 * «Recalcular»: las cifras publicadas que salieron del cálculo toman el valor
 * nuevo (lo que mide no cambia). Las escritas a mano no se tocan. Una cifra que
 * ahora no tiene dato se queda como estaba.
 */
export function refreshSuccessStoryMetrics<B extends PlaceableBlock>(
  current: PlacedMetrics<B>,
  values: ReadonlyMap<SuccessStoryComputedKey, number | null>,
): PlacedMetrics<B> & { updated: number } {
  let updated = 0;
  const refresh = (m: SuccessStoryMetricInput): SuccessStoryMetricInput => {
    if (!m.source) return m;
    const display = formatSuccessStoryComputed(m.source, values.get(m.source) ?? null);
    if (display === null) return m;
    if (display !== m.value) updated += 1;
    return { ...m, value: display };
  };
  return {
    highlights: current.highlights.map(refresh),
    blocks: current.blocks.map((b) => (b.metric ? { ...b, metric: refresh(b.metric) } : b)),
    updated,
  };
}

/** ¿Hay alguna cifra calculada publicada (destacada o de un bloque activo)? */
export function hasComputedSuccessStoryMetric(story: {
  highlights: readonly SuccessStoryMetricInput[];
  blocks: readonly { enabled: boolean; metric: SuccessStoryMetricInput | null }[];
}): boolean {
  return (
    story.highlights.some((h) => h.source) ||
    story.blocks.some((b) => b.enabled && b.metric?.source)
  );
}

// ── Recuadro «Así lo usa…» en las páginas de funcionalidad ────────────────

/** Una frase del bloque para el recuadro: la primera del resultado (o de la solución). */
export function successStoryExcerpt(
  block: { result: string; solution: string },
  max = 200,
): string {
  const plain = (text: string) =>
    text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`#>]+/g, '')
      .replace(/^\s*[-+]\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
  const source = plain(block.result) || plain(block.solution);
  const sentence = /^(.+?[.!?])(\s|$)/.exec(source)?.[1] ?? source;
  if (sentence.length <= max) return sentence;
  const cut = sentence.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max / 2)).trimEnd()}…`;
}

/** Un bloque publicado que enlaza una página de funcionalidad. */
export interface PublicSuccessStoryFeatureUseDto {
  storySlug: string;
  storyName: string;
  blockKey: SuccessStoryBlockKey;
  blockTitle: string;
  excerpt: string;
  logoUrl: string | null;
  logoAlt: string;
}

// ── Medición ──────────────────────────────────────────────────────────────

/** Lo que se cuenta de cada caso (solo el recuento del día, sin datos de nadie). */
export const SUCCESS_STORY_EVENTS = [
  'visit',
  'demo_click',
  'trial_click',
  'website_click',
] as const;
export const SuccessStoryEventEnum = z.enum(SUCCESS_STORY_EVENTS);
export type SuccessStoryEvent = z.infer<typeof SuccessStoryEventEnum>;

export const SuccessStoryEventSchema = z.object({ type: SuccessStoryEventEnum });

/** Periodo de la tarjeta de resultados: 30 o 90 días, o desde siempre. */
export const SUCCESS_STORY_STATS_PERIODS = ['30', '90', 'all'] as const;
export type SuccessStoryStatsPeriod = (typeof SUCCESS_STORY_STATS_PERIODS)[number];

export function parseSuccessStoryStatsPeriod(value: string | undefined): SuccessStoryStatsPeriod {
  return (SUCCESS_STORY_STATS_PERIODS as readonly string[]).includes(value ?? '')
    ? (value as SuccessStoryStatsPeriod)
    : '30';
}

export interface SuccessStoryStatsDto {
  period: SuccessStoryStatsPeriod;
  /** Desde cuándo (null = desde siempre). */
  from: string | null;
  visits: number;
  demoClicks: number;
  trialClicks: number;
  websiteClicks: number;
  /** Formularios «Quiero algo así» enviados desde el caso. */
  formSubmissions: number;
  /** Leads del panel admin que vienen del caso (su campaña). */
  leads: number;
  /** De ellos, los que crearon su cuenta (llegaron a «En prueba»). */
  withAccount: number;
  /** De ellos, los que pagan (llegaron a «Cliente»). */
  paying: number;
}
