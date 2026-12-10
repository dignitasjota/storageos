import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Abstracción del proveedor de IA (modelo de lenguaje con tool-use). La forma
 * sigue la Messages API de Anthropic, de modo que el provider real es fino y el
 * stub la imita. Quién responde lo decide `DelegatingAiProvider`.
 */

export interface AiTextBlock {
  type: 'text';
  text: string;
}
export interface AiToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export type AiContentBlock = AiTextBlock | AiToolUseBlock;

export interface AiToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
}

/** Imagen o PDF que se le pasa al modelo (p. ej. el justificante de un gasto). */
export interface AiFileBlock {
  type: 'image' | 'document';
  source: { type: 'base64'; media_type: string; data: string };
}

export interface AiMessageParam {
  role: 'user' | 'assistant';
  content: string | Array<AiContentBlock | AiToolResultBlock | AiFileBlock>;
}

export interface AiToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** Tokens consumidos por una llamada (los devuelve el proveedor). */
export interface AiUsage {
  /** Toda la entrada, incluida la que va a la caché de prompts. */
  inputTokens: number;
  outputTokens: number;
  /** De la entrada, lo guardado y lo leído de la caché (cada uno a su tarifa). */
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

export interface AiCompletion {
  stopReason: string;
  content: AiContentBlock[];
  /** Consumo de la llamada, si el proveedor lo informa. */
  usage?: AiUsage;
}

/**
 * Prompt de sistema. Con `{ stable, dynamic }`, la parte estable (reglas y
 * contexto que se repite en cada mensaje) se guarda en la caché de prompts de
 * Anthropic y la dinámica (fecha y hora, datos que cambian) va detrás sin caché.
 */
export type AiSystemPrompt = string | { stable: string; dynamic?: string };

/** El prompt de sistema como un solo texto (proveedores sin caché y el simulador). */
export function systemText(system: AiSystemPrompt): string {
  if (typeof system === 'string') return system;
  return system.dynamic ? `${system.stable}\n\n${system.dynamic}` : system.stable;
}

export const AI_PROVIDER = Symbol('AI_PROVIDER');

/** 503: no hay clave con la que responder. */
export function aiNotConfigured(
  message = 'La IA no está configurada.',
): ServiceUnavailableException {
  return new ServiceUnavailableException({ code: 'ai_not_configured', message });
}

/**
 * Fallo del proveedor que se puede explicar al usuario: `busy` (saturado o
 * demasiadas peticiones), `aborted` (el usuario se fue o pulsó «Detener») y
 * `failed` (cualquier otro).
 */
export class AiProviderError extends Error {
  /** Código HTTP del proveedor, si llegó a responder. */
  readonly status: number | undefined;
  /** Lo consumido antes de cortarse (se cobra igual). */
  usage: AiUsage | undefined;

  constructor(
    readonly kind: 'busy' | 'aborted' | 'failed',
    details: { status?: number; usage?: AiUsage } = {},
  ) {
    super(`ai_provider_${kind}`);
    this.status = details.status;
    this.usage = details.usage;
  }
}

/** Por qué falló una prueba de conexión, en palabras. */
export function aiTestFailureMessage(err: unknown, model: string): string {
  if (!(err instanceof AiProviderError)) {
    return `No se pudo conectar (${err instanceof Error ? err.message : String(err)}).`;
  }
  switch (err.status) {
    case 401:
      return 'La clave no es válida.';
    case 403:
      return 'La clave no tiene permiso para usar la API.';
    case 404:
      return `El modelo «${model}» no existe o la clave no tiene acceso a él.`;
    case 400:
      return 'Anthropic ha rechazado la petición: revisa el modelo y el saldo de la cuenta.';
    case 429:
      return 'Demasiadas peticiones, o la cuenta no tiene saldo. Vuelve a intentarlo en un minuto.';
    default:
      if (err.kind === 'busy') {
        return 'El proveedor de IA está saturado o no ha respondido a tiempo. Vuelve a intentarlo.';
      }
      return err.status
        ? `El proveedor de IA ha respondido con un error (${err.status}).`
        : 'No se pudo conectar con el proveedor de IA.';
  }
}

/** Una petición al modelo. `signal` corta la llamada si el usuario se va. */
export interface AiRequest {
  system: AiSystemPrompt;
  messages: AiMessageParam[];
  tools: AiToolDef[];
  signal?: AbortSignal;
}

export abstract class AiProvider {
  /** ¿Está configurado y operativo? (p.ej. hay API key). */
  abstract readonly available: boolean;

  /** Modelo que se usa (para registrar el consumo). */
  abstract readonly modelName: string;

  abstract createMessage(args: AiRequest): Promise<AiCompletion>;

  /**
   * Como `createMessage`, pero va entregando el texto a `onText` según se
   * genera (streaming). Devuelve la respuesta completa al terminar. Por defecto
   * (stub y providers sin streaming) entrega el texto de una vez.
   */
  async streamMessage(args: AiRequest, onText: (delta: string) => void): Promise<AiCompletion> {
    const completion = await this.createMessage(args);
    for (const block of completion.content) {
      if (block.type === 'text' && block.text) onText(block.text);
    }
    return completion;
  }

  /**
   * El proveedor con otra clave y modelo (la clave propia de un tenant). Por
   * defecto el mismo (el de demostración no sale a la red).
   */
  forKey(_apiKey: string, _model: string, _maxTokens?: number, _effort?: AiEffort): AiProvider {
    return this;
  }

  /**
   * La misma clave con otro modelo y otro tope de respuesta (el chat de la web
   * usa uno barato y respuestas cortas). Por defecto, el mismo provider.
   */
  forModel(_model: string, _maxTokens?: number, _effort?: AiEffort): AiProvider {
    return this;
  }
}

/**
 * Cuánto razona el modelo antes de responder (`output_config.effort`). Los
 * modelos recientes razonan por defecto y ese razonamiento cuenta dentro del
 * tope de tokens: para respuestas cortas (chat de la web) se pide `low`.
 */
export type AiEffort = 'low' | 'medium' | 'high';
