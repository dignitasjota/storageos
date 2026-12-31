import { Injectable } from '@nestjs/common';
import { type WhatsappAiProvider, whatsappAiBaseUrl } from '@storageos/shared';

import { safePostJson } from '../../common/security/safe-http-post';
import { isStaging } from '../../common/staging/staging';

import { HANDOFF_MARKER, stripThinking } from './whatsapp-ai-reply';

export interface WhatsappAiConfig {
  provider: WhatsappAiProvider;
  model: string;
  baseUrl: string | null;
  apiKey: string;
  /** Tokens máximos de la respuesta; sin valor, los de siempre. */
  maxOutputTokens?: number | null;
}

export interface WhatsappAiTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface WhatsappAiCompletion {
  /** Sin el razonamiento del modelo (las marcas para el sistema siguen). */
  text: string;
  /** El modelo se quedó sin tokens: la respuesta está a medias. */
  truncated: boolean;
  /** Toda la entrada, incluido lo que va a la caché de prompts. */
  inputTokens: number;
  outputTokens: number;
  /** De la entrada, lo guardado y lo leído de la caché (solo Anthropic). */
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

export class WhatsappAiError extends Error {
  /** `permanent`: no se arregla reintentando (clave, saldo, modelo, URL). */
  constructor(
    message: string,
    readonly permanent = false,
  ) {
    super(message);
  }
}

/**
 * Prompt de sistema: con `{ stable, dynamic }` la parte estable va a la caché
 * de prompts de Anthropic (los demás proveedores reciben el texto entero).
 */
export type WhatsappAiSystem = string | { stable: string; dynamic?: string };

function systemString(system: WhatsappAiSystem): string {
  if (typeof system === 'string') return system;
  return system.dynamic ? `${system.stable}\n\n${system.dynamic}` : system.stable;
}

const MAX_OUTPUT_TOKENS = 700;
/** Los modelos que razonan gastan tokens antes de escribir la respuesta. */
const REASONING_OUTPUT_TOKENS = 2000;
const TIMEOUT_MS = 30_000;

function isReasoningModel(model: string): boolean {
  return /^(o\d|gpt-5)|minimax-m|reason|deepseek-r/i.test(model);
}

/** Los errores de red, en palabras. */
function connectionError(err: unknown): WhatsappAiError {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('unsafe_destination')) {
    return new WhatsappAiError(
      'No se puede usar esa URL: apunta a una red interna o no es un servidor público.',
      true,
    );
  }
  if (message === 'timeout') {
    return new WhatsappAiError('El proveedor de IA tardó demasiado en responder.');
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) {
    return new WhatsappAiError('No se encuentra el servidor del proveedor de IA: revisa la URL.');
  }
  return new WhatsappAiError(`No se pudo conectar con el proveedor de IA: ${message}`);
}

/**
 * Cliente de la IA del asistente de WhatsApp (independiente de la IA del
 * panel). Anthropic por su API; OpenAI, MiniMax y «compatible con OpenAI» por
 * `/chat/completions`. Las llamadas van por `safePostJson`: la URL puede
 * ponerla el tenant, así que no se permiten destinos de la red interna.
 *
 * Con `NODE_ENV=test` (o `WHATSAPP_BUSINESS_MODE=stub` fuera de producción)
 * responde simulado: si el último mensaje pide una persona («humano»/«persona»)
 * devuelve la marca de paso a una persona; si la clave empieza por `invalid`,
 * falla; con «respuesta cortada» devuelve un razonamiento a medias.
 */
@Injectable()
export class WhatsappAiClient {
  get stub(): boolean {
    if (process.env.NODE_ENV === 'test' || isStaging()) return true;
    // En producción nunca se contesta a un cliente con una respuesta inventada.
    return process.env.WHATSAPP_BUSINESS_MODE === 'stub' && process.env.NODE_ENV !== 'production';
  }

  async complete(
    config: WhatsappAiConfig,
    system: WhatsappAiSystem,
    turns: WhatsappAiTurn[],
  ): Promise<WhatsappAiCompletion> {
    if (this.stub) return this.stubComplete(config, turns);
    const base = whatsappAiBaseUrl(config.provider, config.baseUrl);
    if (!base) throw new WhatsappAiError('Falta la URL de la API del proveedor', true);
    if (!config.model) throw new WhatsappAiError('Falta el modelo', true);
    return config.provider === 'anthropic'
      ? this.anthropic(base, config, system, turns)
      : this.openaiFormat(base, config, systemString(system), turns);
  }

  private async anthropic(
    base: string,
    config: WhatsappAiConfig,
    system: WhatsappAiSystem,
    turns: WhatsappAiTurn[],
  ): Promise<WhatsappAiCompletion> {
    const cache = { type: 'ephemeral' } as const;
    const blocks =
      typeof system === 'string'
        ? [{ type: 'text', text: system, cache_control: cache }]
        : [
            { type: 'text', text: system.stable, cache_control: cache },
            ...(system.dynamic ? [{ type: 'text', text: system.dynamic }] : []),
          ];
    const json = await this.post(`${base}/messages`, {
      headers: {
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: {
        model: config.model,
        max_tokens: config.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        system: blocks,
        messages: turns,
      },
    });
    const content = (json.content as { type?: string; text?: string }[] | undefined) ?? [];
    const usage =
      (json.usage as {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      }) ?? {};
    return {
      text: stripThinking(
        content
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n'),
      ),
      truncated: json.stop_reason === 'max_tokens',
      inputTokens:
        (usage.input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    };
  }

  private async openaiFormat(
    base: string,
    config: WhatsappAiConfig,
    system: string,
    turns: WhatsappAiTurn[],
  ): Promise<WhatsappAiCompletion> {
    const max =
      config.maxOutputTokens ??
      (isReasoningModel(config.model) ? REASONING_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS);
    const call = (tokenParam: 'max_tokens' | 'max_completion_tokens') =>
      this.post(`${base}/chat/completions`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        body: {
          model: config.model,
          [tokenParam]: max,
          messages: [{ role: 'system', content: system }, ...turns],
        },
      });
    // OpenAI pide `max_completion_tokens` (sus modelos que razonan rechazan
    // `max_tokens`); los «compatibles» suelen conocer solo el antiguo.
    let json: Record<string, unknown>;
    try {
      json = await call(config.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens');
    } catch (err) {
      const retry =
        config.provider !== 'openai' &&
        err instanceof WhatsappAiError &&
        err.message.includes('max_completion_tokens');
      if (!retry) throw err;
      json = await call('max_completion_tokens');
    }
    const choice = (
      json.choices as { message?: { content?: string }; finish_reason?: string }[] | undefined
    )?.[0];
    const usage = (json.usage as { prompt_tokens?: number; completion_tokens?: number }) ?? {};
    return {
      // Algunos modelos razonadores (p. ej. MiniMax) incluyen su razonamiento.
      text: stripThinking(choice?.message?.content ?? ''),
      truncated: choice?.finish_reason === 'length',
      inputTokens: usage.prompt_tokens ?? 0,
      outputTokens: usage.completion_tokens ?? 0,
    };
  }

  private async post(
    url: string,
    args: { headers: Record<string, string>; body: unknown },
  ): Promise<Record<string, unknown>> {
    let res: { status: number; text: string };
    try {
      res = await safePostJson({
        url,
        headers: { 'Content-Type': 'application/json', ...args.headers },
        body: JSON.stringify(args.body),
        timeoutMs: TIMEOUT_MS,
        maxResponseBytes: 1_000_000,
      });
    } catch (err) {
      throw connectionError(err);
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(res.text) as Record<string, unknown>;
    } catch {
      /* respuesta no JSON */
    }
    if (res.status < 200 || res.status >= 300) {
      const err = json.error as { message?: string } | string | undefined;
      const detail = typeof err === 'string' ? err : err?.message;
      throw new WhatsappAiError(
        `El proveedor de IA respondió ${res.status}${detail ? `: ${detail}` : ''}`,
        res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429,
      );
    }
    return json;
  }

  private stubComplete(config: WhatsappAiConfig, turns: WhatsappAiTurn[]): WhatsappAiCompletion {
    if (config.apiKey.startsWith('invalid')) {
      throw new WhatsappAiError(
        'El proveedor de IA respondió 401: clave no válida (simulado)',
        true,
      );
    }
    const last = [...turns].reverse().find((t) => t.role === 'user')?.content ?? '';
    // «reservar {json}» → la marca de reserva con esos datos (para las pruebas).
    const booking = /^reservar\s+(\{[\s\S]*\})$/i.exec(last.trim());
    const english = /\b(hello|hi|how much|price|please|thanks|storage unit)\b/i.test(last);
    // Resumen para el equipo (prompt de resumen): texto fijo.
    if (last.startsWith('RESUMEN:')) {
      return {
        text: 'Busca un trastero y quiere hablar con el equipo.',
        truncated: false,
        inputTokens: 50,
        outputTokens: 10,
      };
    }
    if (/respuesta cortada/i.test(last)) {
      return {
        text: stripThinking('<think>El cliente pregunta por'),
        truncated: true,
        inputTokens: 100,
        outputTokens: 700,
      };
    }
    const intent = /reclam|queja/i.test(last)
      ? 'reclamacion'
      : /precio|cu[aá]nto|price|how much/i.test(last)
        ? 'precio'
        : /baja/i.test(last)
          ? 'baja'
          : 'otro';
    const text = `[[IDIOMA ${english ? 'en' : 'es'}]] [[INTENCION ${intent}]] ${
      booking
        ? `Perfecto, te lo preparo. [[RESERVA ${booking[1]}]]`
        : /humano|persona/i.test(last)
          ? `Te paso con una persona del equipo, enseguida te escriben. ${HANDOFF_MARKER}`
          : `Respuesta automática (simulada): ${last.slice(0, 80)}`
    }`;
    return { text, truncated: false, inputTokens: 100, outputTokens: 20 };
  }
}
