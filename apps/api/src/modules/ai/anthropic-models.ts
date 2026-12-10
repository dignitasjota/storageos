import { type AiModelListDto, type AiModelOptionDto, SUGGESTED_AI_MODELS } from '@storageos/shared';

import { aiModelPrice, isKnownAiModel } from '../../common/ai-pricing';

const MODELS_URL = 'https://api.anthropic.com/v1/models';
/** La lista no puede dejar la pantalla esperando. */
const TIMEOUT_MS = 8_000;
const MAX_PAGES = 5;

/** Un modelo con su precio, si lo conocemos. */
export function modelOption(id: string, name = id): AiModelOptionDto {
  const price = isKnownAiModel(id)
    ? aiModelPrice(id, { inputPerMTokUsd: 0, outputPerMTokUsd: 0 })
    : null;
  return {
    id,
    name,
    inputPerMTokUsd: price?.inputPerMTokUsd ?? null,
    outputPerMTokUsd: price?.outputPerMTokUsd ?? null,
  };
}

/** La lista fija, para cuando no hay clave o Anthropic no responde. */
export function fallbackModels(): AiModelListDto {
  return { live: false, models: SUGGESTED_AI_MODELS.map((id) => modelOption(id)) };
}

/**
 * Los modelos que puede usar esa clave (`GET /v1/models`, paginado con
 * `after_id`). Lanza si Anthropic no responde bien o no devuelve ninguno.
 */
export async function fetchAnthropicModels(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AiModelListDto> {
  const models: AiModelOptionDto[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${MODELS_URL}?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`;
    const res = await fetchImpl(url, {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`anthropic_models_${res.status}`);
    const body = (await res.json()) as {
      data?: { id?: unknown; display_name?: unknown }[];
      has_more?: boolean;
      last_id?: string | null;
    };
    for (const m of body.data ?? []) {
      if (typeof m.id !== 'string' || !m.id) continue;
      models.push(modelOption(m.id, typeof m.display_name === 'string' ? m.display_name : m.id));
    }
    if (!body.has_more || !body.last_id) break;
    after = body.last_id;
  }
  if (models.length === 0) throw new Error('anthropic_models_empty');
  return { live: true, models };
}
