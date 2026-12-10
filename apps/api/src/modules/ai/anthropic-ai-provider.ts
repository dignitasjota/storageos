import { Logger } from '@nestjs/common';

import {
  type AiCompletion,
  type AiEffort,
  type AiContentBlock,
  AiProvider,
  AiProviderError,
  type AiRequest,
  type AiSystemPrompt,
  type AiToolDef,
  type AiUsage,
} from './ai-provider';

/** Caché de prompts de Anthropic (5 min): solo se aplica a partir de un tamaño mínimo. */
const CACHE = { type: 'ephemeral' } as const;

/**
 * Sistema y herramientas con la caché de prompts: la parte estable se marca y
 * la dinámica va detrás. Con un texto suelto se marca entero.
 */
export function anthropicPromptParts(system: AiSystemPrompt, tools: AiToolDef[]) {
  const blocks =
    typeof system === 'string'
      ? [{ type: 'text' as const, text: system, cache_control: CACHE }]
      : [
          { type: 'text' as const, text: system.stable, cache_control: CACHE },
          ...(system.dynamic ? [{ type: 'text' as const, text: system.dynamic }] : []),
        ];
  const cachedTools = tools.map((t, i) =>
    i === tools.length - 1 ? { ...t, cache_control: CACHE } : t,
  );
  return { system: blocks, tools: cachedTools };
}

/** Tokens de entrada: el total (con la caché) y, de ellos, lo escrito y lo leído. */
function inputUsageOf(u: Record<string, unknown> | undefined): Omit<AiUsage, 'outputTokens'> {
  const n = (k: string) => (typeof u?.[k] === 'number' ? (u[k] as number) : 0);
  const cacheWriteTokens = n('cache_creation_input_tokens');
  const cacheReadTokens = n('cache_read_input_tokens');
  return {
    inputTokens: n('input_tokens') + cacheWriteTokens + cacheReadTokens,
    cacheWriteTokens,
    cacheReadTokens,
  };
}

/** Modelo por defecto si ni el panel ni `AI_MODEL` dicen otro. */
export const DEFAULT_AI_MODEL = 'claude-sonnet-4-6';

/**
 * Tope de la respuesta. Los modelos recientes razonan antes de contestar y ese
 * razonamiento cuenta dentro del tope: con 2048 las respuestas largas (tablas,
 * listados) salían cortadas.
 */
const MAX_TOKENS = 4096;

/** Una respuesta no tarda más de esto; pasado, se corta (antes esperaba sin fin). */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Modelos que admiten `output_config.effort` (los de la generación 5 y los
 * Opus 4.5 a 4.8). A los anteriores no se les manda: darían error.
 */
export function supportsEffort(model: string): boolean {
  return /^claude-(haiku-5|sonnet-5|opus-5|opus-4-[5-8]|fable-5|mythos-5)/.test(model);
}

/**
 * Provider de IA real contra la Messages API de Anthropic (vía `fetch`, sin SDK
 * para no añadir dependencia). La clave y el modelo los decide
 * `PlatformAiSettingsService` (panel admin o variables de entorno).
 */
export class AnthropicAiProvider extends AiProvider {
  private readonly logger = new Logger(AnthropicAiProvider.name);
  private readonly apiKey: string;
  private readonly model: string;

  get modelName(): string {
    return this.model;
  }

  constructor(
    apiKey: string,
    model: string,
    private readonly maxTokens: number = MAX_TOKENS,
    private readonly effort?: AiEffort,
  ) {
    super();
    this.apiKey = apiKey;
    this.model = model || DEFAULT_AI_MODEL;
  }

  get available(): boolean {
    return this.apiKey.length > 0;
  }

  private async request(args: AiRequest, stream: boolean): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = args.signal ? AbortSignal.any([timeout, args.signal]) : timeout;
    try {
      return await this.send(args, stream, signal);
    } catch (err) {
      if (args.signal?.aborted) throw new AiProviderError('aborted');
      if (timeout.aborted) throw new AiProviderError('busy');
      this.logger.error(`Anthropic sin respuesta: ${err instanceof Error ? err.message : err}`);
      throw new AiProviderError('failed');
    }
  }

  private send(args: AiRequest, stream: boolean, signal: AbortSignal): Promise<Response> {
    return fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: this.maxTokens,
        ...(this.effort && supportsEffort(this.model)
          ? { output_config: { effort: this.effort } }
          : {}),
        ...anthropicPromptParts(args.system, args.tools),
        messages: args.messages,
        ...(stream ? { stream: true } : {}),
      }),
    });
  }

  private async assertOk(res: Response): Promise<void> {
    if (res.ok) return;
    const body = await res.text();
    this.logger.error(`Anthropic API ${res.status}: ${body.slice(0, 500)}`);
    // 429 (demasiadas peticiones) y 529/503 (saturado): se puede reintentar enseguida.
    throw new AiProviderError([429, 503, 529].includes(res.status) ? 'busy' : 'failed', {
      status: res.status,
    });
  }

  async createMessage(args: AiRequest): Promise<AiCompletion> {
    const res = await this.request(args, false);
    await this.assertOk(res);
    const data = (await res.json()) as {
      stop_reason: string;
      usage?: Record<string, unknown> & { output_tokens?: number };
      content: Array<
        | { type: 'text'; text: string }
        | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      >;
    };
    const content: AiContentBlock[] = data.content
      .filter((b) => b.type === 'text' || b.type === 'tool_use')
      .map((b) =>
        b.type === 'text'
          ? { type: 'text', text: b.text }
          : { type: 'tool_use', id: b.id, name: b.name, input: b.input },
      );
    return {
      stopReason: data.stop_reason,
      content,
      usage: { ...inputUsageOf(data.usage), outputTokens: data.usage?.output_tokens ?? 0 },
    };
  }

  /**
   * Streaming de la Messages API: eventos SSE `content_block_start` /
   * `content_block_delta` (`text_delta` o `input_json_delta`) /
   * `content_block_stop` / `message_delta` (con `stop_reason`). Se entrega el
   * texto a `onText` según llega y se reconstruyen los bloques completos.
   */
  override async streamMessage(
    args: AiRequest,
    onText: (delta: string) => void,
  ): Promise<AiCompletion> {
    const res = await this.request(args, true);
    await this.assertOk(res);
    if (!res.body) throw new Error('anthropic_stream_without_body');

    const accumulator = new AnthropicStreamAccumulator(onText);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch {
          // Se cortó a mitad: el usuario se fue, el tiempo se acabó o la red.
          throw new AiProviderError(args.signal?.aborted ? 'aborted' : 'failed');
        }
        const { done, value } = chunk;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          accumulator.handleEvent(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
        }
      }
      if (buffer.trim()) accumulator.handleEvent(buffer);
    } catch (err) {
      // Lo consumido hasta el corte se cobra igual: viaja con el error.
      if (err instanceof AiProviderError) err.usage = accumulator.partialUsage();
      throw err;
    }
    return accumulator.result();
  }
}

type PartialBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; json: string };

/**
 * Reconstruye la respuesta a partir de los eventos SSE de Anthropic. Exportado
 * para testearlo sin red.
 */
export class AnthropicStreamAccumulator {
  private readonly blocks = new Map<number, PartialBlock>();
  private stopReason = 'end_turn';
  private input: Omit<AiUsage, 'outputTokens'> = { inputTokens: 0 };
  private outputTokens = 0;
  private textLength = 0;

  constructor(private readonly onText: (delta: string) => void) {}

  /** Un evento SSE (líneas `event:`/`data:` separadas por salto de línea). */
  handleEvent(raw: string): void {
    const dataLine = raw
      .split('\n')
      .find((l) => l.startsWith('data:'))
      ?.slice(5)
      .trim();
    if (!dataLine) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(dataLine) as Record<string, unknown>;
    } catch {
      return;
    }
    const index = typeof event.index === 'number' ? event.index : -1;
    switch (event.type) {
      case 'content_block_start': {
        const block = event.content_block as Record<string, unknown> | undefined;
        if (block?.type === 'text') this.blocks.set(index, { type: 'text', text: '' });
        if (block?.type === 'tool_use') {
          this.blocks.set(index, {
            type: 'tool_use',
            id: String(block.id ?? ''),
            name: String(block.name ?? ''),
            json: '',
          });
        }
        break;
      }
      case 'content_block_delta': {
        const delta = event.delta as Record<string, unknown> | undefined;
        const block = this.blocks.get(index);
        if (!delta || !block) break;
        if (delta.type === 'text_delta' && block.type === 'text') {
          const text = String(delta.text ?? '');
          block.text += text;
          this.textLength += text.length;
          if (text) this.onText(text);
        }
        if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
          block.json += String(delta.partial_json ?? '');
        }
        break;
      }
      case 'message_start': {
        const message = event.message as Record<string, unknown> | undefined;
        const usage = message?.usage as Record<string, unknown> | undefined;
        if (usage) this.input = inputUsageOf(usage);
        break;
      }
      case 'message_delta': {
        const delta = event.delta as Record<string, unknown> | undefined;
        if (typeof delta?.stop_reason === 'string') this.stopReason = delta.stop_reason;
        const usage = event.usage as Record<string, unknown> | undefined;
        if (typeof usage?.output_tokens === 'number') this.outputTokens = usage.output_tokens;
        break;
      }
      case 'error': {
        const err = event.error as Record<string, unknown> | undefined;
        throw new AiProviderError(
          err?.type === 'overloaded_error' || err?.type === 'rate_limit_error' ? 'busy' : 'failed',
        );
      }
      default:
        break;
    }
  }

  /**
   * Consumo de una respuesta que no ha terminado: la entrada la dice el primer
   * evento; la salida, si no llegó, se estima (≈4 caracteres por token).
   */
  partialUsage(): AiUsage | undefined {
    if (this.input.inputTokens === 0) return undefined;
    return {
      ...this.input,
      outputTokens: Math.max(this.outputTokens, Math.ceil(this.textLength / 4)),
    };
  }

  result(): AiCompletion {
    const content: AiContentBlock[] = [...this.blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, b]) => {
        if (b.type === 'text') return { type: 'text', text: b.text };
        let input: Record<string, unknown> = {};
        try {
          input = b.json ? (JSON.parse(b.json) as Record<string, unknown>) : {};
        } catch {
          input = {};
        }
        return { type: 'tool_use', id: b.id, name: b.name, input };
      });
    return {
      stopReason: this.stopReason,
      content,
      usage: { ...this.input, outputTokens: this.outputTokens },
    };
  }
}
