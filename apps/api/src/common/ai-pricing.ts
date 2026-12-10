/**
 * Precio por millón de tokens (USD, entrada / salida) de cada modelo de IA
 * para estimar el coste en Uso, Finanzas, Asistente IA y los avisos.
 *
 * Tarifas de la API de cada proveedor (primera parte, sin lotes). El nombre del
 * modelo se compara por prefijo sin distinguir mayúsculas, así que casan
 * también los identificadores con fecha (`claude-haiku-4-5-20251001`). Para un
 * modelo que no esté aquí se usan los precios de `AI_COST_INPUT_PER_MTOK_USD` /
 * `AI_COST_OUTPUT_PER_MTOK_USD`.
 *
 * Caché de prompts de Anthropic: guardar en caché cuesta 1,25× la entrada y
 * leer de ella 0,1× (0,05× en Opus 5.5 y Sonnet 5.5; 0,025× en Fable y Mythos
 * 5.1 y 5.2).
 *
 *  | Modelo                                  | Entrada | Salida |
 *  |-----------------------------------------|---------|--------|
 *  | Fable 5.2 · Mythos 5.2                  |   8     |   40   |
 *  | Fable 5 / 5.1 · Mythos 5 / 5.1          |  10     |   50   |
 *  | Opus 5.5                                |   4     |   20   |
 *  | Opus 5 · 4.8 · 4.7 · 4.6 · 4.5          |   5     |   25   |
 *  | Opus 4.1 · 4 · 3                        |  15     |   75   |
 *  | Sonnet 5.5 · 5                          |   2     |   10   |
 *  | Sonnet 4.6 · 4.5 · 4 · 3.7 · 3.5        |   3     |   15   |
 *  | Haiku 5.5 (hasta 100K de entrada)       |   0,10  |  0,50  |
 *  | Haiku 4.5                               |   1     |    5   |
 *  | Haiku 3.5                               |   0,80  |    4   |
 *  | Haiku 3                                 |   0,25  |  1,25  |
 *
 * OpenAI y MiniMax (los usa la IA de WhatsApp) según sus páginas de precios.
 */

export interface AiModelPrice {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

/** Tokens de la entrada que fueron a la caché de prompts (van dentro de la entrada total). */
export interface AiCacheTokens {
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

const CACHE_WRITE_FACTOR = 1.25;
const CACHE_READ_FACTOR = 0.1;

interface PriceRow {
  prefixes: string[];
  input: number;
  output: number;
  /** Lectura de caché respecto a la entrada (por defecto, 0,1). */
  cacheRead?: number;
}

// El orden importa: lo más concreto va antes (`claude-opus-5-5` antes que `claude-opus-5`).
const PRICES: PriceRow[] = [
  { prefixes: ['claude-fable-5-2', 'claude-mythos-5-2'], input: 8, output: 40, cacheRead: 0.025 },
  { prefixes: ['claude-fable-5-1', 'claude-mythos-5-1'], input: 10, output: 50, cacheRead: 0.025 },
  { prefixes: ['claude-fable-5', 'claude-mythos-5'], input: 10, output: 50 },
  { prefixes: ['claude-opus-5-5'], input: 4, output: 20, cacheRead: 0.05 },
  {
    prefixes: [
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-opus-4-5',
    ],
    input: 5,
    output: 25,
  },
  {
    prefixes: ['claude-opus-4-1', 'claude-opus-4', 'claude-3-opus'],
    input: 15,
    output: 75,
  },
  { prefixes: ['claude-sonnet-5-5'], input: 2, output: 10, cacheRead: 0.05 },
  { prefixes: ['claude-sonnet-5'], input: 2, output: 10 },
  {
    prefixes: ['claude-sonnet-4', 'claude-3-7-sonnet', 'claude-3-5-sonnet'],
    input: 3,
    output: 15,
  },
  { prefixes: ['claude-haiku-5'], input: 0.1, output: 0.5 },
  { prefixes: ['claude-haiku-4'], input: 1, output: 5 },
  { prefixes: ['claude-3-5-haiku'], input: 0.8, output: 4 },
  { prefixes: ['claude-3-haiku'], input: 0.25, output: 1.25 },
  // OpenAI.
  { prefixes: ['gpt-6-luna'], input: 0.1, output: 0.5 },
  { prefixes: ['gpt-6.1-terra'], input: 1, output: 5 },
  { prefixes: ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol'], input: 2, output: 10 },
  { prefixes: ['gpt-6.2-astra'], input: 8, output: 40 },
  { prefixes: ['gpt-6-astra'], input: 10, output: 50 },
  { prefixes: ['gpt-5.6-luna'], input: 0.2, output: 1.2 },
  { prefixes: ['gpt-5.6-terra'], input: 2, output: 12 },
  { prefixes: ['gpt-5.6-sol', 'gpt-5.5'], input: 5, output: 30 },
  { prefixes: ['gpt-5.4-nano'], input: 0.2, output: 1.25 },
  { prefixes: ['gpt-5.4-mini'], input: 0.75, output: 4.5 },
  { prefixes: ['gpt-5.4'], input: 2.5, output: 15 },
  { prefixes: ['gpt-5.2'], input: 1.75, output: 14 },
  { prefixes: ['gpt-5-nano'], input: 0.05, output: 0.4 },
  { prefixes: ['gpt-5-mini'], input: 0.25, output: 2 },
  { prefixes: ['gpt-5.1', 'gpt-5'], input: 1.25, output: 10 },
  { prefixes: ['gpt-4.1-nano'], input: 0.1, output: 0.4 },
  { prefixes: ['gpt-4.1-mini'], input: 0.4, output: 1.6 },
  { prefixes: ['gpt-4.1'], input: 2, output: 8 },
  { prefixes: ['gpt-4o-mini'], input: 0.15, output: 0.6 },
  { prefixes: ['gpt-4o'], input: 2.5, output: 10 },
  { prefixes: ['o3'], input: 2, output: 8 },
  // MiniMax.
  { prefixes: ['minimax-m4'], input: 0.8, output: 3.1 },
  { prefixes: ['minimax-m3.1-flash'], input: 0.15, output: 0.6 },
  { prefixes: ['minimax-m3', 'minimax-m2'], input: 0.3, output: 1.2 },
];

function priceRow(model: string | null | undefined): PriceRow | null {
  const id = (model ?? '').trim().toLowerCase();
  if (!id) return null;
  return PRICES.find((p) => p.prefixes.some((x) => id === x || id.startsWith(`${x}-`))) ?? null;
}

/**
 * Precios escritos desde el panel (IA de WhatsApp) para modelos que no están en
 * la tabla. Los mantiene al día `WhatsappAiPricesService`.
 */
let customPrices = new Map<string, AiModelPrice>();

export function setCustomAiPrices(prices: ({ model: string } & AiModelPrice)[]): void {
  customPrices = new Map(
    prices.map((p) => [
      p.model.trim().toLowerCase(),
      { inputPerMTokUsd: p.inputPerMTokUsd, outputPerMTokUsd: p.outputPerMTokUsd },
    ]),
  );
}

function customPrice(model: string | null | undefined): AiModelPrice | undefined {
  return customPrices.get((model ?? '').trim().toLowerCase());
}

/** De dónde sale el precio: la tabla, lo escrito en el panel o la estimación. */
export function aiPriceSource(model: string | null | undefined): 'known' | 'custom' | 'estimate' {
  return priceRow(model) ? 'known' : customPrice(model) ? 'custom' : 'estimate';
}

/** Precio del modelo: el de la tabla, el escrito en el panel o el de respaldo. */
export function aiModelPrice(
  model: string | null | undefined,
  fallback: AiModelPrice,
): AiModelPrice {
  const p = priceRow(model);
  return p
    ? { inputPerMTokUsd: p.input, outputPerMTokUsd: p.output }
    : (customPrice(model) ?? fallback);
}

/** ¿Conocemos el precio de este modelo? */
export function isKnownAiModel(model: string | null | undefined): boolean {
  return aiPriceSource(model) !== 'estimate';
}

/**
 * Coste estimado en USD de unos tokens con el precio de su modelo.
 * `inputTokens` es toda la entrada; `cache` dice cuántos de ellos se guardaron
 * o se leyeron de la caché de prompts (cada uno a su tarifa).
 */
export function aiCostUsd(
  model: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
  fallback: AiModelPrice,
  cache?: AiCacheTokens,
): number {
  const p = aiModelPrice(model, fallback);
  const written = cache?.cacheWriteTokens ?? 0;
  const read = cache?.cacheReadTokens ?? 0;
  const input =
    Math.max(inputTokens - written - read, 0) +
    written * CACHE_WRITE_FACTOR +
    read * (priceRow(model)?.cacheRead ?? CACHE_READ_FACTOR);
  return (input * p.inputPerMTokUsd + outputTokens * p.outputPerMTokUsd) / 1_000_000;
}

/** Suma del coste de filas agrupadas por modelo. */
export function aiCostOfRows(
  rows: ({ model: string | null; inputTokens: number; outputTokens: number } & AiCacheTokens)[],
  fallback: AiModelPrice,
): number {
  return rows.reduce(
    (sum, r) => sum + aiCostUsd(r.model, r.inputTokens, r.outputTokens, fallback, r),
    0,
  );
}
